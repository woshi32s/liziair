/* ==========================================================================
   desktop/sidecar-hot-loader.mjs —— 音源边车热更新 ESM Loader 入口
   --------------------------------------------------------------------------
   由 server.mjs 在拉起已启用热更新的音源边车时通过 `--import` 注入。
   支持 Electron (Node 20/22) 与 Windows/Android Node 24。
   ========================================================================== */
import { register } from 'node:module';

if (process.env.LIZI_HOT_SERVICES_DIR && process.env.LIZI_BASE_SERVICES_DIR) {
  register('./sidecar-hot-hooks.mjs', import.meta.url);
}
