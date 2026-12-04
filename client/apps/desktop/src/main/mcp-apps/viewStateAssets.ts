import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import appSdk from '@modelcontextprotocol/ext-apps/app-with-deps?raw';
import viewStateSdk from './viewStateSdk.js?raw';
import composerAttachmentSdk from './composerAttachmentSdk.js?raw';
import viewStateReactSdk from './viewStateSdkReact.js?raw';

const modules = {
  '@modelcontextprotocol/ext-apps': '/__cindy/sdk/ext-apps/app.js',
  '@cindy/ext-apps': '/__cindy/sdk/cindy/view-state.js',
  'cindy/composer-attachment': '/__cindy/sdk/cindy/composer-attachment.js',
  '@cindy/ext-apps/react': '/__cindy/sdk/cindy/view-state-react.js',
};

const assets = new Map([
  [modules['@modelcontextprotocol/ext-apps'], appSdk],
  [modules['@cindy/ext-apps'], viewStateSdk],
  [modules['cindy/composer-attachment'], composerAttachmentSdk],
  [modules['@cindy/ext-apps/react'], viewStateReactSdk],
]);

export const readViewStateAsset = (pathname: string): string | undefined => assets.get(pathname);

/** Keep author import mappings and serve missing modules from this View's isolated origin. */
export function withViewStateSdk(html: string, origin: string): string {
  const offset = html.startsWith('\ufeff') ? 1 : 0;
  const document = parse(html.slice(offset), { sourceCodeLocationInfo: true });
  let insertion = offset;
  let authoredMap: { start: number; end: number; value: Record<string, unknown> } | undefined;
  const authored = new Set<string>();
  const nodes: DefaultTreeAdapterTypes.Node[] = [document];
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.nodeName === '#documentType')
      insertion = (node.sourceCodeLocation?.endOffset ?? 0) + offset;
    if ('tagName' in node && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const location = node.sourceCodeLocation;
      if (node.tagName === 'head' && location?.startTag) insertion = location.startTag.endOffset + offset;
      const type = node.attrs.find(attr => attr.name === 'type')?.value
        .replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase();
      if (node.tagName === 'script' && type === 'importmap') {
        const content = node.childNodes.map(child => 'value' in child ? child.value : '').join('');
        try {
          const map = JSON.parse(content);
          if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
          for (const name of Object.keys(modules)) {
            if (Object.entries(map.imports ?? {}).some(([key, value]) =>
              (key === name || (key.endsWith('/') && name.startsWith(key))) &&
              (value === null || (typeof value === 'string' && (key === name || value.endsWith('/')))),
            )) authored.add(name);
          }
          if (!authoredMap && (map.imports === undefined ||
              (map.imports && typeof map.imports === 'object' && !Array.isArray(map.imports))) &&
              location?.startTag && location.endTag) {
            authoredMap = {
              start: location.startTag.endOffset + offset,
              end: location.endTag.startOffset + offset,
              value: map,
            };
          }
        } catch { /* Keep malformed author maps intact for the browser to report. */ }
      }
    }
    if ('childNodes' in node)
      for (let index = node.childNodes.length - 1; index >= 0; index--) nodes.push(node.childNodes[index]);
  }
  const imports = Object.fromEntries(Object.entries(modules)
    .filter(([name]) => !authored.has(name)).map(([name, pathname]) => [name, origin + pathname]));
  if (!Object.keys(imports).length) return html;
  const serialize = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  if (authoredMap) {
    const value = { ...authoredMap.value, imports: {
      ...(authoredMap.value.imports as Record<string, unknown> | undefined), ...imports,
    } };
    return html.slice(0, authoredMap.start) + serialize(value) + html.slice(authoredMap.end);
  }
  const script = '<script type="importmap">' + serialize({ imports }) + '</script>';
  return html.slice(0, insertion) + script + html.slice(insertion);
}
