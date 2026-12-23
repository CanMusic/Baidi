import { createRequire } from 'node:module';
import { globSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

const problems = [];
const reviews = [];

/** 对具名函数、组件、方法及带业务分支的回调检查中文说明。 */
function needsComment(ts, node) {
  const parent = node.parent;
  if (node.name || ts.isConstructorDeclaration(node) || ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) return true;
  if (ts.isBlock(node.body) && node.body.statements.length > 1) return true;
  return /\b(?:throw|await|if|return|async)\b/.test(node.getText()) || node.body.getText().includes('\n');
}

/** 允许在变量声明、属性或整条路由注册语句前说明函数职责。 */
function hasComment(ts, node) {
  let current = node;
  while (current) {
    if (/\/\*\*(?:(?!\*\/)[\s\S])*[\u4e00-\u9fff](?:(?!\*\/)[\s\S])*\*\/\s*$/.test(current.getFullText().slice(0, current.getLeadingTriviaWidth()))) return true;
    const parent = current.parent;
    if (!parent || ts.isFunctionLike(parent) || ts.isBlock(parent)) break;
    if (ts.isCallExpression(parent) && parent.arguments.length > 1 && !ts.isExpressionStatement(parent.parent)) break;
    current = parent;
  }
  return false;
}

/** 按语法树中的实际标记计行，忽略注释和 JSX 空白，保留多行模板中的内容。 */
function codeLines(ts, source) {
  const lines = new Set();
  /** 跳过文档节点，避免把 JSDoc 里的示例或类型算作代码。 */
  function collect(node) {
    if (ts.isJSDoc(node)) return;
    if (!ts.isToken(node)) {
      for (const child of node.getChildren(source)) collect(child);
      return;
    }
    const start = node.getStart(source);
    let line = source.getLineAndCharacterOfPosition(start).line;
    for (const part of source.text.slice(start, node.end).split(/\r?\n/)) {
      if (part.trim()) lines.add(line);
      line++;
    }
  }
  collect(source);
  return [...lines];
}

/** 检查静态导入、动态导入、重导出和本地路径是否越过应用边界。 */
function checkImport(ts, node, file, root) {
  const specifier = node.moduleSpecifier ?? (ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === 'require') ? node.arguments[0] : undefined);
  if (!specifier || !ts.isStringLiteralLike(specifier)) return;
  const name = specifier.text;
  if (name.startsWith('@webrtsp/') || (name.startsWith('.') && relative(root, resolve(dirname(file), name)).startsWith('..' + sep))) {
    problems.push(file + ' 引用了应用外部的产品代码 ' + name);
  }
}

/** 汇总单文件违规项和需要人工复核的复杂结构。 */
function checkFile(ts, root, file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const lines = codeLines(ts, source);
  /** 将字符位置换算为从零开始的行号。 */
  const line = position => source.getLineAndCharacterOfPosition(position).line;
  if (lines.length > 300) reviews.push(file + ' 有效行数 ' + lines.length);
  let checked = 0;
  /** 每个函数独立计算条件嵌套，避免外层组件影响内部事件处理函数。 */
  function visit(node, depth) {
    checkImport(ts, node, file, root);
    if (ts.isFunctionLike(node) && node.body) {
      depth = 0;
      const start = line(node.getStart());
      const length = lines.filter(value => value >= start && value <= line(node.end)).length;
      const location = file + ':' + (start + 1);
      if (length > 50) reviews.push(location + ' 函数有效行数 ' + length);
      if (needsComment(ts, node)) {
        checked++;
        if (!hasComment(ts, node)) problems.push(location + ' 缺少中文函数注释');
      }
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isSwitchStatement(node)) {
      if (++depth === 4) reviews.push(file + ':' + (line(node.getStart()) + 1) + ' 条件嵌套超过三层');
    }
    ts.forEachChild(node, child => visit(child, depth));
  }
  visit(source, 0);
  return checked;
}

for (const app of ['edge', 'cloud']) {
  const root = resolve('apps', app);
  const ts = createRequire(resolve(root, 'package.json'))('typescript');
  const files = globSync('apps/' + app + '/{server,web}/src/**/*.{ts,tsx}');
  if (!files.length) throw new Error(app + ' 未找到源码');
  const checked = files.reduce((sum, file) => sum + checkFile(ts, root, file), 0);
  console.log(app, '已检查', files.length, '个文件和', checked, '个函数');
}
for (const review of reviews) console.log('复核', review);
for (const item of problems) console.error(item);
if (problems.length) process.exitCode = 1;
