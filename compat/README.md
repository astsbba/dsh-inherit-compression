# DSH 0.3 / 0.4 兼容补丁

`node_modules` 不入库。在 DSH 0.4.0-rc.1 上，插件运行时需要：

1. 从 DSH 的 `resources/app.asar` 里抽出 `@deepseek-ai/dsh-session` 及其依赖闭包
   （本机共 13 个包：`dsh-session`、`dsh-llm`、`dsh-brand`、`dsh-util-values`、
   `dsh-util-crypto`、`dsh-timeout`、`dsh-error`、`dsh-typert-protocol`、`cordis`、
   `cordis-plugin-loader`、`cordis-plugin-include`、`cosmokit`、`schemastery`），
   放到插件自己的 `node_modules/@deepseek-ai/`，
   因为升级后 profile 默认不再给插件解析这些 peer。
   当前已把插件直接依赖的 `dsh-session`、`dsh-brand`、`dsh-util-values` 升到 0.4.0-rc.1
   （`dsh-session` 的已知事件表新增 `environment/change`），其余闭包包保持原抽取版本。

2. 用本目录 `dsh-log-contract/lib/` 下的三个文件覆盖
   `node_modules/dsh-log-contract/lib/` 的同名文件：
   - `modern-fold.js`：0.3 移除纯函数 `foldSurface` 后的 v3/v4 表面折叠实现；
   - `vocab.js`、`host-probes.js`：改为引用本地 `modern-fold.js`，不再从
     `@deepseek-ai/dsh-session` 导入已删除的 `foldSurface`。

插件源码里的 `lib/adapter/dsh.js` 也已改成镜像折叠，不依赖 `foldSurface` 导出。
