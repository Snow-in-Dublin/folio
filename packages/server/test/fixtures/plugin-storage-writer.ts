import { PluginRegistryStore } from '../../src/plugins/registry.ts'

const [configDir = '', pluginId = '', prefix = '', count = '0'] = process.argv.slice(2)
const store = new PluginRegistryStore({ configDir })
await Promise.all(Array.from({ length: Number(count) }, (_v, n) =>
  store.updatePluginData(pluginId, data => { data[`${prefix}${n}`] = n })))
