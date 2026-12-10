import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// CloudFront Functions runtime 2.0 is ES 5.1 plus a short list; Node accepts far more, so check syntax here.
const text = readFileSync(new URL('../lib/edge/router.js', import.meta.url), 'utf8');
const sf = ts.createSourceFile('router.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function violations(): string[] {
  const out: string[] = [];
  const add = (n: ts.Node, kind: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    out.push(`line ${line + 1}: ${kind}`);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isForOfStatement(n)) add(n, 'for...of');
    if (ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) add(n, 'spread');
    if (ts.isObjectBindingPattern(n) || ts.isArrayBindingPattern(n)) add(n, 'destructuring');
    if (ts.isParameter(n) && n.initializer) add(n, 'default parameter value');
    if (ts.isOptionalChain(n)) add(n, 'optional chaining');
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
    ) {
      add(n, 'nullish operator');
    }
    if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) add(n, 'class');
    if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n)) && n.asteriskToken) {
      add(n, 'generator');
    }
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
      add(n, 'async closure');
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('edge router stays within CloudFront JS runtime 2.0 syntax', () => {
  it('uses no unsupported constructs', () => {
    expect(violations()).toEqual([]);
  });
});
