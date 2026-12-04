import type { ESTree, Plugin, Rule } from "@oxlint/plugins";

const SCREAMING_SNAKE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const PASCAL_CASE_PATTERN = /^[A-Z][A-Za-z0-9]*$/;
const TYPE_PARAMETER_PATTERN = /^T(?:[A-Z0-9][A-Za-z0-9]*)?$/;
const DIRECTIVE_PATTERN = /^\s*(?:eslint|oxlint)-|@ts-(?:ignore|expect-error|nocheck)/;
const LEGAL_PATTERN = /SPDX-License-Identifier|Copyright/;
const EXTERNAL_REFERENCE_PATTERN = /https?:\/\/\S+/;

const noComments: Rule = {
  create(context) {
    return {
      Program(program) {
        const exportStarts = program.body
          .filter((statement) => statement.type.startsWith("Export"))
          .map((statement) => statement.range[0]);
        for (const comment of context.sourceCode.getAllComments()) {
          const documentsExport =
            comment.type === "Block" &&
            comment.value.startsWith("*") &&
            exportStarts.some(
              (start) =>
                start >= comment.range[1] &&
                context.sourceCode.text.slice(comment.range[1], start).trim() === "",
            );
          const allowed =
            !DIRECTIVE_PATTERN.test(comment.value) &&
            (documentsExport ||
              LEGAL_PATTERN.test(comment.value) ||
              EXTERNAL_REFERENCE_PATTERN.test(comment.value));
          if (!allowed) {
            context.report({
              loc: comment.loc,
              message:
                "Comments are banned. Make the code say it by renaming, extracting, or typing. Allowed: JSDoc on an export, a license header, or a link explaining an external constraint.",
            });
          }
        }
      },
    };
  },
};

function bindingNames(pattern: ESTree.Node): readonly ESTree.Node[] {
  if (pattern.type === "Identifier") {
    return [pattern];
  }
  if (pattern.type === "AssignmentPattern") {
    return bindingNames(pattern.left);
  }
  if (pattern.type === "RestElement") {
    return bindingNames(pattern.argument);
  }
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element) => (element ? bindingNames(element) : []));
  }
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property) => {
      if (property.type === "RestElement") {
        return bindingNames(property.argument);
      }
      return property.shorthand ? [] : bindingNames(property.value);
    });
  }
  return [];
}

function isGlobalConstant(declarator: ESTree.VariableDeclarator): boolean {
  const declaration = declarator.parent;
  if (declaration.type !== "VariableDeclaration" || declaration.kind !== "const") {
    return false;
  }
  const scope = declaration.parent.type;
  const initializer = declarator.init?.type;
  return (
    (scope === "Program" || scope === "ExportNamedDeclaration") &&
    initializer !== "ArrowFunctionExpression" &&
    initializer !== "FunctionExpression"
  );
}

const naming: Rule = {
  create(context) {
    function checkValueName(node: ESTree.Node, globalConstant: boolean): void {
      if (node.type !== "Identifier") {
        return;
      }
      if (SCREAMING_SNAKE_PATTERN.test(node.name)) {
        if (!globalConstant) {
          context.report({
            node,
            message: `"${node.name}": SCREAMING_SNAKE_CASE is only for module-level constants.`,
          });
        }
      } else if (node.name.slice(1).includes("_")) {
        context.report({ node, message: `"${node.name}": use camelCase.` });
      }
    }

    function checkParameters(node: ESTree.Function | ESTree.ArrowFunctionExpression): void {
      for (const parameter of node.params) {
        const pattern = parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
        for (const name of bindingNames(pattern)) {
          checkValueName(name, false);
        }
      }
    }

    function checkTypeName(id: ESTree.Node | null): void {
      if (id?.type === "Identifier" && !PASCAL_CASE_PATTERN.test(id.name)) {
        context.report({ node: id, message: `"${id.name}": use PascalCase for types.` });
      }
    }

    return {
      VariableDeclarator(node) {
        for (const name of bindingNames(node.id)) {
          checkValueName(name, isGlobalConstant(node));
        }
      },
      FunctionDeclaration(node) {
        if (node.id) {
          checkValueName(node.id, false);
        }
        checkParameters(node);
      },
      FunctionExpression: checkParameters,
      ArrowFunctionExpression: checkParameters,
      ClassDeclaration(node) {
        checkTypeName(node.id);
      },
      TSInterfaceDeclaration(node) {
        checkTypeName(node.id);
      },
      TSTypeAliasDeclaration(node) {
        checkTypeName(node.id);
      },
      TSTypeParameter(node) {
        if (node.parent.type === "TSMappedType" || node.parent.type === "TSInferType") {
          return;
        }
        if (!TYPE_PARAMETER_PATTERN.test(node.name.name)) {
          context.report({
            node,
            message: `"${node.name.name}": prefix type parameters with T, as in TKey.`,
          });
        }
      },
    };
  },
};

const topLevelReturnType: Rule = {
  create(context) {
    function check(statement: ESTree.Node): void {
      if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
        check(statement.declaration);
      } else if (statement.type === "FunctionDeclaration" && !statement.returnType) {
        context.report({ node: statement, message: "Declare the return type." });
      } else if (statement.type === "VariableDeclaration") {
        for (const { id, init } of statement.declarations) {
          if (
            (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression") &&
            !init.returnType &&
            !("typeAnnotation" in id && id.typeAnnotation)
          ) {
            context.report({ node: init, message: "Declare the return type." });
          }
        }
      }
    }
    return {
      Program(program) {
        program.body.forEach(check);
      },
    };
  },
};

const readonlyProperties: Rule = {
  create(context) {
    return {
      TSPropertySignature(node) {
        if (!node.readonly) {
          context.report({ node, message: "Mark the property readonly." });
        }
      },
    };
  },
};

const interfaceOverIntersection: Rule = {
  create(context) {
    return {
      TSTypeAliasDeclaration(node) {
        const type = node.typeAnnotation;
        if (
          type.type === "TSIntersectionType" &&
          type.types.every(
            (member) => member.type === "TSTypeReference" || member.type === "TSTypeLiteral",
          )
        ) {
          context.report({ node, message: "Use `interface … extends` to combine object types." });
        }
      },
    };
  },
};

const plugin: Plugin = {
  meta: { name: "aran" },
  rules: {
    "no-comments": noComments,
    naming,
    "top-level-return-type": topLevelReturnType,
    "readonly-properties": readonlyProperties,
    "interface-over-intersection": interfaceOverIntersection,
  },
};

export default plugin;
