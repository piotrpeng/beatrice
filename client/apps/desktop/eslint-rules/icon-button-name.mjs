const ATTRIBUTES = new Set(['aria-label', 'aria-labelledby']);

function attribute(opening, name) {
  return opening.attributes.find((item) => item.type === 'JSXAttribute' && item.name.name === name);
}

function expression(value) {
  return value?.type === 'JSXExpressionContainer' ? value.expression : value;
}

function usableName(value) {
  if (!value || value.type === 'JSXEmptyExpression') return false;
  if (value.type === 'Identifier' && value.name === 'undefined') return false;
  return value.type !== 'Literal' || (typeof value.value === 'string' && Boolean(value.value.trim()));
}

function namesButton(opening) {
  return opening.attributes.some((item) => item.type === 'JSXSpreadAttribute' ||
    (ATTRIBUTES.has(item.name.name) && usableName(expression(item.value))));
}

function iconSize(value) {
  if (value?.type === 'Literal') return typeof value.value === 'string' && /^icon(?:-|$)/.test(value.value);
  if (value?.type === 'ConditionalExpression') return iconSize(value.consequent) || iconSize(value.alternate);
  return false;
}

function importNames(program) {
  const icons = new Set();
  const iconNamespaces = new Set();
  const buttons = new Set();
  for (const item of program.body) {
    if (item.type !== 'ImportDeclaration' || item.importKind === 'type') continue;
    for (const specifier of item.specifiers) {
      if (specifier.importKind === 'type') continue;
      if (item.source.value === 'lucide-react') {
        (specifier.type === 'ImportNamespaceSpecifier' ? iconNamespaces : icons).add(specifier.local.name);
      }
      if (/(?:^|\/)ui\/button(?:\.tsx?)?$/.test(item.source.value) && specifier.imported?.name === 'Button') {
        buttons.add(specifier.local.name);
      }
    }
  }
  return { icons, iconNamespaces, buttons };
}

function knownIcon(name, { icons, iconNamespaces }) {
  if (name.type === 'JSXIdentifier') return name.name === 'svg' || icons.has(name.name);
  return name.type === 'JSXMemberExpression' && iconNamespaces.has(name.object.name);
}

function classifyChildren(children, imports) {
  let icon = false;
  for (const child of children) {
    const type = classifyChild(child, imports);
    if (type === 'other') return 'other';
    icon ||= type === 'icon';
  }
  return icon ? 'icon' : 'empty';
}

function classifyChild(node, imports) {
  switch (node.type) {
    case 'JSXText':
      return node.value.trim() ? 'other' : 'empty';
    case 'JSXExpressionContainer':
      return classifyChild(node.expression, imports);
    case 'ConditionalExpression':
      return classifyChildren([node.consequent, node.alternate], imports);
    case 'LogicalExpression':
      return classifyChildren(node.operator === '&&' ? [node.right] : [node.left, node.right], imports);
    case 'JSXFragment':
      return classifyChildren(node.children, imports);
    case 'JSXElement': {
      const { name } = node.openingElement;
      if (knownIcon(name, imports)) return 'icon';
      if (name.type === 'JSXIdentifier' && name.name === 'span') {
        const hidden = attribute(node.openingElement, 'aria-hidden');
        const value = expression(hidden?.value)?.value;
        if (hidden && (hidden.value === null || value === 'true' || value === true)) return 'empty';
        return classifyChildren(node.children, imports);
      }
      return 'other';
    }
    case 'JSXEmptyExpression':
      return 'empty';
    case 'Literal':
      return node.value === null || typeof node.value === 'boolean' || node.value === '' ? 'empty' : 'other';
    case 'Identifier':
      return node.name === 'undefined' ? 'empty' : 'other';
    default:
      return 'other';
  }
}

function namedBySlot(element) {
  const host = element.parent?.openingElement;
  return host && attribute(host, 'asChild') && namesButton(host);
}

export default {
  meta: { name: 'kwork-accessibility' },
  rules: {
    'icon-button-name': {
      meta: {
        type: 'problem',
        schema: [],
        messages: { unnamed: 'Give this icon button an accessible name via aria-label, aria-labelledby, or text.' },
      },
      create(context) {
        let imports;
        return {
          Program(program) {
            imports = importNames(program);
          },
          JSXElement(element) {
            const opening = element.openingElement;
            if (opening.name.type !== 'JSXIdentifier' || namesButton(opening) || namedBySlot(element)) return;
            const name = opening.name.name;
            const designButton = imports.buttons.has(name);
            if (!designButton && name !== 'button') return;
            const contents = classifyChildren(element.children, imports);
            if (contents === 'icon' ||
                (designButton && contents === 'empty' && iconSize(expression(attribute(opening, 'size')?.value)))) {
              context.report({ node: opening, messageId: 'unnamed' });
            }
          },
        };
      },
    },
  },
};
