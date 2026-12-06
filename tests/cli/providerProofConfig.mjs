// Substitute only deployment settings in the built CLI entry modules and their chunks.
let config;

export function initialize(value) {
  config = value;
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  const bundle = config.bundle.endsWith('/') ? config.bundle : config.bundle + '/';
  if (!url.startsWith(bundle) || result.format !== 'module' || result.source == null) return result;
  const source = Buffer.from(result.source).toString();
  const anchor = 'var control = valuesOf(SPEC);';
  if (!source.includes(anchor)) return result;
  const overrides = Object.entries(config.control).map(([key, values]) =>
    JSON.stringify(key) + ': {...base[' + JSON.stringify(key) + '], ...' + JSON.stringify(values) + '}');
  const configured = 'var control = ((base) => ({...base, ' + overrides.join(', ') + '}))(valuesOf(SPEC));';
  return { ...result, source: source.replace(anchor, configured) };
}
