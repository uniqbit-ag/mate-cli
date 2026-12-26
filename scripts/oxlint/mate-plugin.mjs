const sameText = (context, a, b) => context.sourceCode.getText(a) === context.sourceCode.getText(b);

const noInlineErrorMessage = {
  meta: { type: "suggestion" },
  create(context) {
    return {
      ConditionalExpression(node) {
        const { test, consequent, alternate } = node;
        if (
          test.type !== "BinaryExpression" ||
          test.operator !== "instanceof" ||
          test.right.type !== "Identifier" ||
          test.right.name !== "Error" ||
          consequent.type !== "MemberExpression" ||
          consequent.computed ||
          consequent.property.name !== "message" ||
          !sameText(context, test.left, consequent.object) ||
          alternate.type !== "CallExpression" ||
          alternate.callee.type !== "Identifier" ||
          alternate.callee.name !== "String" ||
          alternate.arguments.length !== 1 ||
          !sameText(context, test.left, alternate.arguments[0])
        ) {
          return;
        }
        const subject = context.sourceCode.getText(test.left);
        context.report({
          node,
          message: `Use errorMessage(${subject}) from runtime/error-message instead of repeating its body.`,
        });
      },
    };
  },
};

const noLocalRecordGuard = {
  meta: { type: "suggestion" },
  create(context) {
    return {
      TSTypePredicate(node) {
        const type = node.typeAnnotation?.typeAnnotation;
        if (
          !type ||
          context.sourceCode.getText(type).replace(/\s+/g, "") !== "Record<string,unknown>"
        ) {
          return;
        }
        context.report({
          node,
          message:
            "Import isRecord from runtime/is-record instead of declaring a record guard here.",
        });
      },
    };
  },
};

const isSeparator = (node) =>
  (node?.type === "Identifier" && node.name === "sep") ||
  (node?.type === "MemberExpression" && !node.computed && node.property.name === "sep");

const isSlash = (node) => node?.type === "Literal" && node.value === "/";

const methodCall = (node, name) =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.property.name === name;

function slashedOperand(node) {
  if (methodCall(node, "replaceAll")) {
    const [from, to] = node.arguments;
    return isSeparator(from) && isSlash(to) ? node.callee.object : null;
  }
  if (!methodCall(node, "join") || !isSlash(node.arguments[0])) return null;
  const split = node.callee.object;
  return methodCall(split, "split") && isSeparator(split.arguments[0]) ? split.callee.object : null;
}

const noInlineSlashPath = {
  meta: { type: "suggestion" },
  create(context) {
    return {
      CallExpression(node) {
        const operand = slashedOperand(node);
        if (!operand) return;
        context.report({
          node,
          message: `Use slashPath(${context.sourceCode.getText(operand)}) from runtime/slash-path instead of replacing the separator here.`,
        });
      },
    };
  },
};

function startsWithParentSegment(node) {
  if (node?.type === "Literal") return node.value === "..";
  if (node?.type === "TemplateLiteral") {
    return (
      node.quasis[0].value.cooked === ".." &&
      node.expressions.length === 1 &&
      isSeparator(node.expressions[0])
    );
  }
  return (
    node?.type === "BinaryExpression" &&
    node.operator === "+" &&
    startsWithParentSegment(node.left) &&
    isSeparator(node.right)
  );
}

const noInlineContainment = {
  meta: { type: "suggestion" },
  create(context) {
    return {
      CallExpression(node) {
        if (!methodCall(node, "startsWith") || !startsWithParentSegment(node.arguments[0])) return;
        context.report({
          node,
          message:
            "Use isWithin(target, root) from runtime/physical-path, or isStrictlyWithin when the root itself does not count: inline checks accept the direct parent or refuse names such as `..cache`.",
        });
      },
    };
  },
};

const ESCAPES_MATCH = "\\$&";

const matchesDot = ({ pattern, flags }) =>
  new RegExp(pattern, flags.replace(/[gy]/g, "")).test(".");

const noInlineRegExpEscape = {
  meta: { type: "suggestion" },
  create(context) {
    return {
      CallExpression(node) {
        if (!methodCall(node, "replace") && !methodCall(node, "replaceAll")) return;
        const [from, to] = node.arguments;
        if (!from?.regex || to?.type !== "Literal" || to.value !== ESCAPES_MATCH) return;
        if (!matchesDot(from.regex)) return;
        context.report({
          node,
          message: `Use escapeRegExp(${context.sourceCode.getText(node.callee.object)}) from runtime/escape-regexp instead of listing the special characters here. For a glob, split on the wildcard or replace its escaped form afterwards.`,
        });
      },
    };
  },
};

export default {
  meta: { name: "mate" },
  rules: {
    "no-inline-containment": noInlineContainment,
    "no-inline-error-message": noInlineErrorMessage,
    "no-inline-regexp-escape": noInlineRegExpEscape,
    "no-inline-slash-path": noInlineSlashPath,
    "no-local-record-guard": noLocalRecordGuard,
  },
};
