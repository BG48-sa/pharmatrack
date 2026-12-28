// Lets node load the app's service modules as Vite does: extensionless relative
// imports resolve to .ts, type-only names are dropped, and import.meta.env exists. Import this first, then
// `await import('../../services/….ts')`.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

registerHooks({
  resolve(specifier, context, next) {
    const own = /^\.\.?\//.test(specifier) && !/\.\w+$/.test(specifier) && !context.parentURL?.includes('/node_modules/');
    return next(own ? `${specifier}.ts` : specifier, context);
  },
  load(url, context, next) {
    if (!/\/frontend\/(services\/\w+|types)\.ts(\?|$)/.test(url)) return next(url, context);
    const code = readFileSync(fileURLToPath(url.split('?')[0]), 'utf8')
      .replaceAll('import.meta.env', '({ BASE_URL: "https://app.test/", DEV: false } as Record<string, any>)');
    const { outputText } = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});

/** Cache Storage of one origin, in memory. Seed: { cacheName: { url: body } }. */
export const fakeCaches = (seed = {}, base = 'https://app.test/') => {
  const key = (r) => new URL(typeof r === 'string' ? r : r.url, base).href;
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    return {
      match: async (r) => m.get(key(r))?.clone(),
      put: async (r, res) => { m.set(key(r), res.clone()); },
      addAll: async (rs) => { for (const r of rs) { const res = await globalThis.fetch(r); if (!res.ok) throw new TypeError('addAll'); m.set(key(r), res); } },
    };
  };
  for (const [name, files] of Object.entries(seed)) {
    stores.set(name, new Map(Object.entries(files).map(([u, body]) => [key(u), new Response(body)])));
  }
  return {
    open,
    keys: async () => [...stores.keys()],
    delete: async (n) => stores.delete(n),
    match: async (r) => { for (const m of stores.values()) if (m.has(key(r))) return m.get(key(r)).clone(); return undefined; },
    stores,
  };
};
