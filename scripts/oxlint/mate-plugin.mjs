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

const statementsOf = (node) => (node.type === "BlockStatement" ? node.body : [node]);

const throwsAgain = (node, name) =>
  node?.type === "ThrowStatement" &&
  node.argument.type === "Identifier" &&
  node.argument.name === name;

function handlesOnlyMissing(param, body) {
  if (param?.type !== "Identifier" || body.type !== "BlockStatement") return false;
  const [check, next, ...rest] = body.body;
  if (check?.type !== "IfStatement" || check.alternate || rest.length > 0) return false;
  const { test } = check;
  if (test.type !== "BinaryExpression" || test.right.value !== "ENOENT") return false;
  const [first] = statementsOf(check.consequent);
  if (test.operator === "!==") {
    return throwsAgain(first, param.name) && next?.type !== "ThrowStatement";
  }
  return (
    test.operator === "===" && first?.type !== "ThrowStatement" && throwsAgain(next, param.name)
  );
}

const isReadFile = (node) => {
  const called =
    methodCall(node, "readFile") ||
    (node?.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "readFile");
  if (!called) return false;
  const [file, encoding] = node.arguments;
  return file !== undefined && (encoding === undefined || encoding.value === "utf8");
};

const noInlineOptionalRead = {
  meta: { type: "suggestion" },
  create(context) {
    const report = (node) =>
      context.report({
        node,
        message:
          'Use readFileIfExists(file) or readFileIfExists(file, "utf8") from runtime/read-file-if-exists and handle its null instead of checking for ENOENT here.',
      });
    const openTries = [];
    return {
      TryStatement(node) {
        openTries.push({ node, awaited: [] });
      },
      AwaitExpression(node) {
        openTries.at(-1)?.awaited.push(node);
      },
      "TryStatement:exit"(node) {
        const { awaited } = openTries.pop();
        openTries.at(-1)?.awaited.push(...awaited);
        const inBlock = awaited.filter(
          ({ range }) => range[0] >= node.block.range[0] && range[1] <= node.block.range[1],
        );
        if (inBlock.length !== 1 || !isReadFile(inBlock[0].argument)) return;
        if (node.handler && handlesOnlyMissing(node.handler.param, node.handler.body)) report(node);
      },
      CallExpression(node) {
        if (!methodCall(node, "catch") || !isReadFile(node.callee.object)) return;
        const [handler] = node.arguments;
        if (handler?.type !== "ArrowFunctionExpression") return;
        if (handlesOnlyMissing(handler.params[0], handler.body)) report(node);
      },
    };
  },
};

const ESCAPES_MATCH = "\\$&";

const escapesForRegExp = ({ pattern, flags }) => {
  const characters = new RegExp(pattern, flags.replace(/[gy]/g, ""));
  return characters.test(".") && !characters.test("_");
};

const noInlineRegExpEscape = {
  meta: { type: "suggestion" },
  create(context) {
    return {
      CallExpression(node) {
        if (!methodCall(node, "replace") && !methodCall(node, "replaceAll")) return;
        const [from, to] = node.arguments;
        if (!from?.regex || to?.type !== "Literal" || to.value !== ESCAPES_MATCH) return;
        if (!escapesForRegExp(from.regex)) return;
        context.report({
          node,
          message: `Use escapeRegExp(${context.sourceCode.getText(node.callee.object)}) from runtime/escape-regexp instead of listing the special characters here. For a glob, split on the wildcard or replace its escaped form afterwards.`,
        });
      },
    };
  },
};

const SPAWNS_GIT = /^(?:spawn|execFile)/;

const calleeName = ({ callee }) =>
  callee.type === "MemberExpression" && !callee.computed ? callee.property.name : callee.name;

const namesGit = (node) =>
  node?.type === "CallExpression" ? namesGit(node.arguments[0]) : node?.value === "git";

const mayCarryEnv = (options) =>
  options !== undefined &&
  (options.type === "ObjectExpression"
    ? options.properties.some(
        (property) =>
          property.type === "SpreadElement" || (property.key.name ?? property.key.value) === "env",
      )
    : !/^(?:Array|Function|ArrowFunction)Expression$/.test(options.type));

const gitEnvironmentRule = {
  meta: { type: "problem" },
  create(context) {
    return {
      CallExpression(node) {
        const [program, args, options] = node.arguments;
        if (!namesGit(program)) return;
        if (!SPAWNS_GIT.test(calleeName(node) ?? "")) return;
        if (mayCarryEnv(args?.type === "ObjectExpression" ? args : options)) return;
        context.report({
          node,
          message:
            "Pass env: gitEnvironment() from runtime/companion-git: an inherited GIT_DIR, as in a Git hook, points git at another repository than cwd.",
        });
      },
    };
  },
};

export default {
  meta: { name: "mate" },
  rules: {
    "git-environment": gitEnvironmentRule,
    "no-inline-containment": noInlineContainment,
    "no-inline-error-message": noInlineErrorMessage,
    "no-inline-optional-read": noInlineOptionalRead,
    "no-inline-regexp-escape": noInlineRegExpEscape,
    "no-inline-slash-path": noInlineSlashPath,
    "no-local-record-guard": noLocalRecordGuard,
  },
};
