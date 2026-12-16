import {runCampaign as campaign} from '../src/campaign.mjs';
import {inspectProduct} from '../src/product.mjs';

// Synthetic CDP servers and temporary test checkouts have no OS listener
// or product installation. Supply their identity explicitly only in tests.
export function runCampaign(config, options={}) {
  const runtime={pid:process.pid,creationId:'fixture',userDataDir:config.clientRoot};
  return campaign(config,{
    async inspect(cfg,{signal,live}) {
      const meta=await inspectProduct(cfg,{signal,live:false});
      if (!live) return meta;
      return {checkout:cfg.clientRoot,version:meta.version,commit:meta.commit,
        traceFiles:meta.traceFiles,warnings:[],desktopRuntime:runtime};
    },
    resolveRuntime:async()=>runtime,
    ...options,
  });
}
