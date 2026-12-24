import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';

const entry = `
  import { createRoot } from 'react-dom/client';
  import { MemoryRouter } from 'react-router-dom';
  import { TooltipProvider } from '@/components/ui/tooltip';
  import { AutomationPage } from '@/react-app/domains/automation/automation-page';
  createRoot(document.getElementById('root')).render(
    <MemoryRouter initialEntries={['/automation']}><TooltipProvider><AutomationPage /></TooltipProvider></MemoryRouter>
  );
`;

// Keep the page, card, selection controls, dialog, filtering and Chinese resources from
// the configured checkout. No preload, account database, backend or scheduler is attached.
const services = `
  const empty = async () => [];
  const noop = () => null;
  const deny = () => { window.stepMutation = true; throw Error('测试夹具禁止写操作'); };
  export const useAccountId = () => 'qa-component';
  export const listAutomationJobs = async () => [true, true, false].map((enabled, i) => ({
    id:'qa-' + i, name:'测试定时任务 ' + (i+1), prompt:'组件测试', enabled, mode:'ask',
    cron:'0 8 * * *', scheduleKind:'cycle', createdAt:Date.now()-i, model:'', sessionMode:'isolated'
  }));
  export const getCalendarEvents = empty, listAutomationRuns = empty, listModels = empty;
  export const deleteAutomationJob = deny, updateAutomationRun = deny, deleteAutomationRun = deny, deleteAutomationRunsForJob = deny,
    unlinkAutomationJobSession = deny, setAutomationEnabled = deny, runJobNow = deny;
  export const useUiStateStore = select => select({setHomeSurfaceActive:noop});
  const store = {workspaces:[]};
  export const useOpenworkStore = Object.assign(select=>select(store),{getState:()=>store}), useMobileworkStore = useOpenworkStore, selectActiveWorkspace = noop;
  export const useBootState = () => ({status:'ready'});
  export const ModuleCollapsedHeaderActions = noop, consumeAutomationExpertPickResume = noop,
    abandonAutomationExpertPickIfPicking = noop, CreateAutomationModal = noop,
    CalendarLegend = noop, MonthCalendar = noop, STATUS_LABELS = {}, RunRecordRow = noop,
    RunRecordsToolbar = noop, TemplateGrid = noop, TemplatePickerDialog = noop;
  export const refreshWorkspaceModels = noop, toast = {error:console.error}, openIssueFeedbackReport = deny,
    createManagerHandoffRequestId = deny, stageManagerComposerHandoff = deny, managerHandoffNavigationState = deny,
    resolveOpenworkConnection = deny, resolveMobileworkConnection = deny, createOpenworkServerClient = deny, createMobileworkServerClient = deny, workspaceSessionRoute = deny;
  export const WORKSPACE_SESSIONS_CHANGED_EVENT = 'qa:sessions', workspaceModelsInvalidatedEvent = 'qa:models';
`;
const replacements = new Set([
  '../auth/auth-provider','../auth/mobilework-client','../../shell/ui-state-store','../../shell/boot-state','../../shell/module-layout',
  '@/react-app/kernel/store','@/react-app/kernel/selectors','../shared/refresh-workspace-models',
  './automation-runner','./month-calendar','./template-grid','./automation-run-table','./create-automation-modal',
  './automation-expert-pick-handoff','../experts/manager-composer-handoff','@mobilework/host-platform/manager-composer-handoff','@/components/ui/sonner',
  '@/react-app/shell/openwork-connection','@/react-app/shell/mobilework-connection','@/app/lib/openwork-server','@/app/lib/mobilework-server','../../shell/workspace-routes',
  '../session/sync/workspace-sessions-changed','@/app/lib/provider-events',
  '@/react-app/domains/settings/mobilework/components/issue-feedback-host',
]);

export function fixtureZhLocale(app) {
  const local=path.join(app,'src/i18n/locales/zh.ts');
  return existsSync(local) ? local : path.resolve(app,'../../packages/host-platform/src/i18n/locales/zh.ts');
}

export async function buildFixture(clientRoot, directory) {
  const app = path.join(clientRoot,'apps/app');
  const req = createRequire(path.join(app, 'package.json'));
  const {build} = createRequire(req.resolve('vite'))('esbuild');
  const {compile} = createRequire(req.resolve('@tailwindcss/vite'))('@tailwindcss/node');
  // Mirror the Vite channel constant when the configured client provides it.
  const channelFile=path.join(app,'scripts/channel-display.cjs');
  function optional(file) {
    try { req.resolve(file); }
    catch(e) { if(e.code==='MODULE_NOT_FOUND')return; throw e; }
    return req(file);
  }
  const channel=optional(channelFile);
  const version=optional(path.join(clientRoot,'constants.json'))?.productVersion??req('./package.json').version;
  const zhLocaleImport = fixtureZhLocale(app);
  const result = await build({
    stdin:{contents:entry, resolveDir:app, loader:'tsx'}, absWorkingDir:app,
    bundle:true, platform:'browser', jsx:'automatic', metafile:true, write:false, logLevel:'silent',
    alias:{'@':path.join(app,'src')}, loader:{'.svg':'dataurl'},
    define:{
      'process.env.NODE_ENV':'"production"',
      'import.meta.env':JSON.stringify({PROD:true,DEV:false,MODE:'production',BASE_URL:'./',
        VITE_MOBILEWORK_APP_VERSION:req('./package.json').version,VITE_MOBILEWORK_PRODUCT_VERSION:version}),
      ...(channel && {__MOBILEWORK_CHANNEL_DISPLAY__:JSON.stringify(channel)})
    },
    plugins:[{ name:'isolated-automation', setup(b) {
      b.onResolve({filter:/.*/}, ({path:p}) => {
        if (replacements.has(p)) return {namespace:'qa',path:'services'};
        if (p === '@/i18n') return {namespace:'qa',path:'i18n'};
      });
      b.onLoad({filter:/.*/, namespace:'qa'}, ({path:p}) => ({
        resolveDir:app,
        contents:p === 'services' ? services : `
          import zh from ${JSON.stringify(zhLocaleImport)};
          export function t(key, params={}) {
            return (zh[key] || key).replace(/\\{(\\w+)\\}/g, (_, name) => params[name] ?? '');
          }
        `
      }));
    }}]
  });
  const candidates = new Set();
  // The 1.3 shell re-exports dialogs from host-platform. Include their actual
  // bundled sources so overlays and hit testing use the same utility classes.
  for (const file of Object.keys(result.metafile.inputs).filter(f =>
    /^(?:src|\.\.\/\.\.\/packages\/host-platform\/src)\/.*\.tsx?$/.test(f))) {
    const source = await readFile(path.join(app,file),'utf8');
    for (const word of source.match(/[^\s"'`{}]+/g) || []) candidates.add(word);
  }
  const base = path.join(app,'src/app');
  const styles = (await readFile(path.join(base,'index.css'),'utf8'))
    .replace(/^@(import|config)\s+[^;]+;/gm,'');
  const colorsImport = existsSync(path.join(app, 'src/styles/colors.css'))
    ? '../styles/colors.css'
    : existsSync(path.resolve(base,'../../../../packages/host-platform/src/styles/workspace.css'))
      ? '../../../../packages/host-platform/src/styles/workspace.css'
      : '../../../../packages/host-platform/src/styles/colors.css';
  const compiler = await compile('@import "tailwindcss" source(none);\n@import ' + JSON.stringify(colorsImport) + ';\n' + styles,
    {base, onDependency() {}});
  // Vite normally serves static navigation icons from public/.
  const icons='automation-nav-icons';
  await mkdir(path.join(directory,icons),{recursive:true});
  for (const name of ['schedule.svg','records.svg']) {
    await copyFile(path.join(app,'public',icons,name),path.join(directory,icons,name)).catch(e=>{
      if(e.code!=='ENOENT')throw e;
    });
  }
  await Promise.all([
    writeFile(path.join(directory,'page.js'),result.outputFiles[0].contents),
    writeFile(path.join(directory,'page.css'),compiler.build([...candidates])),
    writeFile(path.join(directory,'page.html'),`<!doctype html><html lang="zh-CN" data-theme="light">
      <meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'">
      <link rel="stylesheet" href="page.css"><div id="root" style="height:100vh"></div>
      <script src="page.js"></script></html>`)
  ]);
  return process.env.MOBILEWORK_EVAL_TEST_ELECTRON ||
    createRequire(path.join(clientRoot,'apps/desktop/package.json'))('electron');
}
