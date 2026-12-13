import path from 'node:path';
import {lstat, realpath} from 'node:fs/promises';

// A shell tokenizer may emit an empty fragment inside a pipeline. Never infer
// permission from the remaining fragments. Validate the entire original input
// against a small, non-executing grammar for reading this case's output files.
export async function isFixtureOutputRead(job, input) {
  if (!input || Object.keys(input).some(k=>!['command','description','timeout'].includes(k))) return false;
  const command=input.command;
  if (typeof command!=='string' || !command || command.length>8192 ||
      /[\r\n\x00-\x1f\x7f\x60&<>#@*?\u2018-\u201f\u2028\u2029]/u.test(command) ||
      !Array.isArray(job.expected?.files) || !job.output_dir || !job.workspace) return false;
  const declared=new Set(job.expected.files.filter(n=>typeof n==='string' && path.basename(n)===n));
  const vars=new Map();
  const token=/^\$[a-z][a-z0-9_]{0,30}$/i;
  const literal=/^"([^"$]+)"$/u;
  const validPath=async value=>{
    const filename=literal.exec(value)?.[1];
    if(!filename || !path.isAbsolute(filename) || /[\[\]]/.test(filename))return false;
    const name=path.basename(filename);
    if(!declared.has(name) || filename!==path.join(job.output_dir,name))return false;
    const [root,out,actual,stat]=await Promise.all([
      realpath(job.workspace),realpath(job.output_dir),realpath(filename),lstat(filename),
    ]);
    const rel=path.relative(root,out);
    return stat.isFile() && stat.nlink===1 && actual===path.join(out,name) &&
      rel!=='' && rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel);
  };
  let reads=0;
  try {
    for(const statement of command.split(';')) {
      const line=statement.trim();
      if(!line)continue;
      const assign=/^(\$[a-z][a-z0-9_]{0,30}) *= *(.+)$/i.exec(line);
      const dest=assign?.[1].toLowerCase();
      if(dest && (vars.has(dest)||/^\$(?:env|host|profile|pwd|input|args|error|pid|executioncontext)$/i.test(dest)))return false;
      const expr=assign?.[2]??line;
      if(dest && literal.test(expr)){
        if(!await validPath(expr))return false;
        vars.set(dest,'path');
        continue;
      }
      const get=/^Get-Content +(?:-(?:Literal)?Path +)?(\$\w+|"[^"$]+")(?: +-Raw)?(?: +-Encoding +UTF8)?( *\| *ConvertFrom-Json)?$/i.exec(expr);
      if(get){
        if(token.test(get[1]) ? vars.get(get[1].toLowerCase())!=='path' : !await validPath(get[1]))return false;
        if(dest)vars.set(dest,get[2]?'json':'text');
        reads++;
        continue;
      }
      const chars=/^\((\$\w+)\.ToCharArray\(\) *\| *Where-Object *\{ *\$_ +-notmatch +'\\s' *\}\)\.Count$/i.exec(expr);
      if(dest && chars && vars.get(chars[1].toLowerCase())==='text'){
        vars.set(dest,'number');
        continue;
      }
      const display=/^Write-Output +\((.+)\)$/i.exec(expr);
      if(dest || !display || !display[1].split('+').every(part=>{
        const value=part.trim();
        if(literal.test(value))return true;
        const ref=/^(\$\w+)((?:\.[a-z_][a-z0-9_]*|\[\d+\])*)$/i.exec(value);
        if(!ref)return false;
        const type=vars.get(ref[1].toLowerCase());
        return type==='json'||(type==='number' && !ref[2]);
      }))return false;
    }
    return reads>0;
  } catch { return false; }
}
