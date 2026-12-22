const sameText = (context, a, b) =>
  context.sourceCode.getText(a) === context.sourceCode.getText(b);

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

export default {
  meta: { name: "mate" },
  rules: {
    "no-inline-error-message": noInlineErrorMessage,
    "no-local-record-guard": noLocalRecordGuard,
  },
};
