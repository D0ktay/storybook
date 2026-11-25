import {
  type ESTreeNode as Node,
  type SourceEditor,
  calledMethodName,
  isFunction,
  isValueWrapper,
  staticKey,
  textOf,
} from 'storybook/internal/csf-tools';

// Functions that keep the function they are given rather than call it while the script loads:
// lifecycle hooks and timers run it once the story renders, spies and listeners when it is called.
const KEEPING_FUNCTIONS = new Set(
  (
    '$effect afterUpdate onDestroy onMount requestAnimationFrame setInterval setTimeout ' +
    'action fn vi.fn'
  ).split(' ')
);

const KEEPING_METHODS = new Set(['addEventListener', 'removeEventListener']);

// The config keys whose functions Storybook runs before a story renders.
const BEFORE_RENDER_KEYS = new Set(['beforeAll', 'beforeEach', 'decorators', 'loaders', 'render']);

// Whether code of a story file's script may run while the script loads. A change made then is in
// the value the story renders with; one an event handler or `onMount` makes later is the story's
// own state. A function runs unless every use of it keeps it for later, so an unknown use runs it.
// `calledElsewhere` names functions another script may call while it loads.
export function runsWhileLoading(
  node: Node,
  editor: SourceEditor,
  calledElsewhere: ReadonlySet<string> = new Set(),
  visiting: Set<Node> = new Set()
): boolean {
  const fn = enclosingFunction(node, editor);
  if (!fn) {
    return true;
  }
  // A recursive function runs as often as its first caller.
  if (visiting.has(fn)) {
    return false;
  }
  visiting.add(fn);
  const { read: held, parent: holder } = outermost(fn, editor);
  if (isKept(held, holder, editor) || isStoryHandler(held, editor)) {
    return false;
  }
  const id =
    fn.type === 'FunctionDeclaration'
      ? fn.id
      : holder?.type === 'VariableDeclarator' && holder.init === held
        ? holder.id
        : undefined;
  const binding = id?.type === 'Identifier' ? editor.scopes.bindingOf(id) : undefined;
  if (!binding) {
    return runsWhileLoading(fn, editor, calledElsewhere, visiting);
  }
  if (binding.scope === editor.scopes.program && calledElsewhere.has(binding.name)) {
    return true;
  }
  return binding.references.some((reference) => {
    if (reference.type !== 'Identifier') {
      return false;
    }
    return (
      !isKeptForLater(reference, editor) &&
      runsWhileLoading(reference, editor, calledElsewhere, visiting)
    );
  });
}

// Whether a read of a function only keeps it for later: an export, a lifecycle hook, a timer, a
// listener or a story's handler.
export function isKeptForLater(reference: Node, editor: SourceEditor): boolean {
  const { read, parent } = outermost(reference, editor);
  return (
    parent?.type === 'ExportSpecifier' ||
    isKept(read, parent, editor) ||
    isStoryHandler(read, editor)
  );
}

// The node a value is read as once the wrappers around it are left out, and what holds it.
function outermost(value: Node, editor: SourceEditor) {
  let read = value;
  let parent = editor.parentOf(read);
  while (parent && isValueWrapper(parent)) {
    read = parent;
    parent = editor.parentOf(read);
  }
  return { read, parent };
}

// `onMount(fn)` or `button.addEventListener('click', fn)`, with `onMount` not the story file's own.
function isKept(value: Node, parent: Node | null, editor: SourceEditor): boolean {
  if (
    (parent?.type !== 'CallExpression' && parent?.type !== 'NewExpression') ||
    parent.callee === value
  ) {
    return false;
  }
  if (KEEPING_METHODS.has(calledMethodName(parent.callee) ?? '')) {
    return true;
  }
  let root: Node = parent.callee;
  while (root.type === 'MemberExpression') {
    root = root.object;
  }
  const binding = root.type === 'Identifier' ? editor.scopes.bindingOf(root) : undefined;
  return KEEPING_FUNCTIONS.has(textOf(parent.callee)) && (!binding || binding.kind === 'import');
}

// `onclick: () => count++` in a story's args: a handler a story holds outside its before-render
// keys, in `defineMeta()`, the default export or an exported story.
function isStoryHandler(value: Node, editor: SourceEditor): boolean {
  let node = value;
  let parent = editor.parentOf(node);
  let held = false;
  while (parent) {
    if (parent.type === 'Property' && parent.value === node) {
      if (BEFORE_RENDER_KEYS.has(staticKey(parent) ?? '')) {
        return false;
      }
      held = true;
    } else if (
      parent.type !== 'ObjectExpression' &&
      parent.type !== 'ArrayExpression' &&
      !isValueWrapper(parent)
    ) {
      break;
    }
    node = parent;
    parent = editor.parentOf(node);
  }
  if (!held || !parent) {
    return false;
  }
  if (parent.type === 'CallExpression') {
    return parent.callee !== node && textOf(parent.callee) === 'defineMeta';
  }
  const declaration =
    parent.type === 'VariableDeclarator' && parent.init === node ? editor.parentOf(parent) : null;
  return (
    parent.type === 'ExportDefaultDeclaration' ||
    (declaration !== null && editor.parentOf(declaration)?.type === 'ExportNamedDeclaration')
  );
}

function enclosingFunction(node: Node, editor: SourceEditor): Node | undefined {
  for (let current = editor.parentOf(node); current; current = editor.parentOf(current)) {
    if (isFunction(current)) {
      return current;
    }
  }
  return undefined;
}
