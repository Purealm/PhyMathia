#!/usr/bin/env node
/**
 * T221 丙 / D-L6-7 源码脆弱字面断言冻结棘轮（backlog #648）。
 *
 * 口径（只冻结 C 类新增，不整域重写存量，也不把 A/B 健康守卫当债）：
 *   - 追踪「源码文本变量」：fs.readFileSync 读 .js/.py 源码（排除 .css/.html/.json/.map）、
 *     _runner.mjs 导出的源码读取口（code / readJs / bundleSource / bundleChunk 等），
 *     以及它们的别名、.slice/.replace 派生、拼接模板，和把源码变量作为实参传入的函数形参。
 *     通过 AST 词法作用域解析绑定（同名形参遮蔽外层源码变量时不会误判）。
 *   - 在这些源码文本变量上的「存在性断言」（缺少就 throw：`!src.includes(x)`、
 *     `src.indexOf(x) < 0`、`!/re/.test(src)`、`!src.match(/re/)`）计为 C 类脆弱字面。
 *   - 豁免（不计 C）：
 *       A 类健康/退役守卫：「禁止出现 X」负向断言（`src.includes(x)` 或 `/re/.test(src)` 直接进 if-throw）；
 *       B 类接口/常量契约：纯 `/api/...` 路径字面、纯 `phymathia_*` 存储键字面；
 *       计数类守卫：`src.match(/re/).length` 数值比较、动态 needle 循环；
 *       CSS / 运行时 DOM 结果（innerHTML 等）上的断言（不是源码字符串变量）。
 *     例外：源码窗口切片变量（`src.slice(at, at + N)` 派生）上的存在性断言一律计 C（位置窗口最脆弱）。
 *
 * 用法：
 *   node scripts/gates/check_source_assertions.mjs                 校验棘轮（并入 npm run verify）
 *   node scripts/gates/check_source_assertions.mjs --report         列出所有 C 类命中位置
 *   node scripts/gates/check_source_assertions.mjs --update         收紧基线（总处数只减不增）
 *   node scripts/gates/check_source_assertions.mjs --self-test      内置规则自测
 *   node scripts/gates/check_source_assertions.mjs --root DIR       指定仓库根目录
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const ROOT = path.resolve(opt('root', path.resolve(SCRIPT_DIR, '..', '..')));
const baselinePathFor = (root) => path.join(root, 'scripts', 'gates', 'source_assertions_baseline.json');
const BASELINE_REL = 'scripts/gates/source_assertions_baseline.json';

const SLICE_METHODS = new Set(['slice', 'substring', 'substr']);
const PASSTHROUGH_METHODS = new Set(['slice', 'substring', 'substr', 'replace', 'replaceAll', 'trim', 'trimStart', 'trimEnd']);

// 判断 readFileSync 目标是否 JS/PY 源码（排除样式、HTML、JSON、sourcemap）
function isSourceReadCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const fn = node.expression;
  const isRead = ts.isIdentifier(fn)
    ? fn.text === 'readFileSync'
    : ts.isPropertyAccessExpression(fn) && fn.name.text === 'readFileSync';
  if (!isRead || !node.arguments.length) return false;
  const argText = node.arguments[0].getText();
  if (/\.(css|html|json|map)(['"`?\\]|$)/.test(argText)) return false;
  return /src\/(static\/(js|dist)|server|main\.py)|harness\/|\.(js|py)['"`]/.test(argText);
}

function staticString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const sub = staticString(span.expression);
      if (sub === null) return null;
      out += sub + span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = staticString(node.left);
    const r = staticString(node.right);
    return l !== null && r !== null ? l + r : null;
  }
  if (ts.isParenthesizedExpression(node)) return staticString(node.expression);
  return null;
}

// B 类接口/常量契约：纯 API 路径或纯 localStorage 键（字面内层引号先剥掉）
function isBClassConstant(needle) {
  const s = needle.trim().replace(/^['"`]+|['"`]+$/g, '');
  if (/^phymathia_[A-Za-z0-9_]+$/.test(s)) return true;
  if (/^\/api\/[A-Za-z0-9_/{}/:.-]*$/.test(s)) return true;
  return false;
}

function walk(node, cb) {
  cb(node);
  ts.forEachChild(node, (c) => walk(c, cb));
}

function isFunctionLikeNode(n) {
  return ts.isFunctionLike(n);
}

// 分析 _runner.mjs：找出源码工厂函数名与源码常量值名（含未 export 但会被拼接/导入的助手）
export function analyzeRunnerHelpers(runnerText) {
  const sf = ts.createSourceFile('_runner.mjs', runnerText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const factories = new Set();
  const values = new Set();
  const localFnNames = new Set(['readJs', 'bundleSource', 'bundleChunk']);

  const exprReadsSource = (root) => {
    let found = false;
    walk(root, (n) => {
      if (found) return;
      if (isSourceReadCall(n)) found = true;
      else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && localFnNames.has(n.expression.text)) found = true;
    });
    return found;
  };

  // 两轮以解析 readContinentSrc 依赖 bundleSource 之类的局部链
  for (let pass = 0; pass < 3; pass++) {
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && exprReadsSource(stmt.body)) {
        localFnNames.add(stmt.name.text);
        factories.add(stmt.name.text);
      }
      if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer) continue;
          if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) {
            if (exprReadsSource(d.initializer.body)) {
              localFnNames.add(d.name.text);
              factories.add(d.name.text);
            }
          } else if (exprReadsSource(d.initializer)) {
            values.add(d.name.text);
          }
        }
      }
    }
  }
  return { factories: [...factories], values: [...values] };
}

// 单文件扫描：返回 [{ line, kind, needle, slice }]
export function scanSourceText(text, { fileName = 'smoke.mjs', runnerFactories = [], runnerValues = [] } = {}) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const defaultFactories = new Set(['readJs', 'bundleSource', 'bundleChunk', 'readContinentSrc', ...runnerFactories]);
  const defaultValues = new Set(['code', ...runnerValues]);

  // ---- 1. 词法作用域树与声明绑定 ----
  const scopeMap = new Map();
  const makeScope = (node, parent) => {
    const s = { node, parent, decls: new Map(), fnParamDecls: [] };
    scopeMap.set(node, s);
    return s;
  };
  const rootScope = makeScope(sf, null);
  const scopeNodes = [rootScope];
  walk(sf, (n) => {
    if (n !== sf && (isFunctionLikeNode(n) || ts.isBlock(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isCatchClause(n))) {
      let p = n.parent;
      while (p && !scopeMap.has(p)) p = p.parent;
      const s = makeScope(n, p ? scopeMap.get(p) : rootScope);
      scopeNodes.push(s);
    }
  });
  const scopeOfNode = (node) => {
    let p = node.parent;
    while (p && !scopeMap.has(p)) p = p.parent;
    return p ? scopeMap.get(p) : rootScope;
  };
  const addDecl = (name, rec) => {
    const s = rec.scope;
    if (!s.decls.has(name)) s.decls.set(name, []);
    s.decls.get(name).push(rec);
    return rec;
  };

  const localFactoryNames = new Set(); // 本文件内返回源码的局部函数名（仅用于无 import 时的直写箭头函数快路径）
  const paramToFn = new Map();

  // 收集导入与变量/参数/函数声明
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      const nb = stmt.importClause && stmt.importClause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          const imported = el.propertyName ? el.propertyName.text : el.name.text;
          const local = el.name.text;
          const isRunner = mod.endsWith('_runner.mjs');
          const isFactoryImport = isRunner ? defaultFactories.has(imported) : localFactoryNames.has(local);
          const isValueImport = isRunner && defaultValues.has(imported);
          addDecl(local, {
            name: local, node: el, scope: rootScope, isImport: true,
            isSource: isValueImport, isSlice: false,
            imported, module: mod, isFactoryImport, fnNode: null,
          });
        }
      }
    }
  }

  // 声明收集需按词法位置绑定到最内层作用域（含 for 块内 let 等）
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const init = n.initializer || null;
      addDecl(n.name.text, {
        name: n.name.text, node: n, init, scope: scopeOfNode(n),
        isSource: false, isSlice: false, fnNode: init && isFunctionLikeNode(init) ? init : null,
      });
    } else if (ts.isParameter(n) && ts.isIdentifier(n.name)) {
      const fn = (() => { let p = n.parent; while (p && !isFunctionLikeNode(p)) p = p.parent; return p; })();
      if (fn) {
        const rec = addDecl(n.name.text, {
          name: n.name.text, node: n, init: null, scope: scopeOfNode(n),
          isSource: false, isSlice: false, paramIndex: fn.parameters.indexOf(n), fnNode: fn,
        });
        paramToFn.set(n, fn);
        const fscope = scopeMap.get(fn);
        if (fscope) fscope.fnParamDecls[fn.parameters.indexOf(n)] = rec;
      }
    } else if (ts.isFunctionDeclaration(n) && n.name) {
      addDecl(n.name.text, {
        name: n.name.text, node: n, init: null, scope: scopeOfNode(n),
        isSource: false, isSlice: false, fnNode: n,
      });
    }
  });

  const resolveIdent = (idNode) => {
    if (!ts.isIdentifier(idNode)) return null;
    let s = scopeOfNode(idNode);
    while (s) {
      const list = s.decls.get(idNode.text);
      if (list && list.length) {
        // 多个同名声明时取声明位置最近且不晚于使用点的（近似块级遮蔽）
        const pos = idNode.getStart(sf);
        const before = list.filter(d => d.node.getStart(sf) <= pos);
        const chosen = (before.length ? before : list).slice(-1)[0];
        return chosen;
      }
      s = s.parent;
    }
    return null;
  };

  // ---- 2. 源码工厂集合（函数节点）与源码文本数据流不动点 ----
  const sourceFnNodes = new Set(); // FunctionLike AST 节点，调用返回源码文本
  const isFactoryDecl = (rec) => rec && (rec.isFactoryImport || (rec.fnNode && sourceFnNodes.has(rec.fnNode)));

  const exprIsSource = (node) => {
    if (!node) return false;
    if (ts.isIdentifier(node)) {
      const rec = resolveIdent(node);
      return !!(rec && rec.isSource);
    }
    if (ts.isCallExpression(node)) {
      const ex = node.expression;
      if (ts.isIdentifier(ex)) {
        const rec = resolveIdent(ex);
        if (isFactoryDecl(rec)) return true;
        if (!rec && defaultFactories.has(ex.text) && localFactoryNames.has(ex.text)) return true;
      }
      if (ts.isPropertyAccessExpression(ex) && PASSTHROUGH_METHODS.has(ex.name.text)) {
        return exprIsSource(ex.expression);
      }
      if (isSourceReadCall(node)) return true;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'code' && ts.isIdentifier(node.expression) && node.expression.text === '_runner') return false;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return exprIsSource(node.left) || exprIsSource(node.right);
    }
    if (ts.isConditionalExpression(node)) {
      return exprIsSource(node.whenTrue) || exprIsSource(node.whenFalse);
    }
    if (ts.isTemplateExpression(node)) return node.templateSpans.some((s) => exprIsSource(s.expression));
    if (ts.isParenthesizedExpression(node)) return exprIsSource(node.expression);
    return false;
  };

  const exprIsSlice = (node) => {
    if (!node) return false;
    if (ts.isIdentifier(node)) {
      const rec = resolveIdent(node);
      return !!(rec && rec.isSlice);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && SLICE_METHODS.has(node.expression.name.text) && exprIsSource(node.expression.expression)) {
      return true;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return exprIsSlice(node.left) && exprIsSlice(node.right);
    }
    if (ts.isParenthesizedExpression(node)) return exprIsSlice(node.expression);
    return false;
  };

  // 本地函数体返回源码的识别（收集 return 表达式与箭头简写体）
  const fnReturnsSource = (fnNode) => {
    const body = fnNode.body;
    if (!body) return false;
    if (!ts.isBlock(body)) return exprIsSource(body);
    let found = false;
    walk(body, (n) => {
      if (found) return;
      if (n !== body && isFunctionLikeNode(n)) return; // 不深入嵌套函数
      if (ts.isReturnStatement(n) && n.expression && exprIsSource(n.expression)) found = true;
    });
    // walk 仍会进入子函数节点再返回，上面 return 不够阻止遍历子节点，改用显式递归跳过
    found = false;
    const visitReturns = (n) => {
      if (found) return;
      if (n !== body && isFunctionLikeNode(n)) return;
      if (ts.isReturnStatement(n) && n.expression && exprIsSource(n.expression)) { found = true; return; }
      ts.forEachChild(n, visitReturns);
    };
    visitReturns(body);
    return found;
  };

  // 收集所有 VariableDeclaration 与 Parameter 绑定列表（避免按名字误改同名绑定）
  const allDecls = [];
  for (const s of scopeNodes) for (const list of s.decls.values()) for (const d of list) allDecls.push(d);

  for (let iter = 0; iter < 12; iter++) {
    let changed = false;
    const markSource = (d, slice) => {
      if (d && !d.isImport && !d.isSource) { d.isSource = true; changed = true; }
      if (d && slice && !d.isSlice) { d.isSlice = true; changed = true; }
    };

    for (const d of allDecls) {
      if (d.isImport || !d.init) continue;
      if (!d.isSource && exprIsSource(d.init)) markSource(d, false);
      if (!d.isSlice && d.isSource && exprIsSlice(d.init)) markSource(d, true);
      // 函数/箭头体返回源码 → 该变量对应 fnNode 注册为源码工厂
      if (d.fnNode && !sourceFnNodes.has(d.fnNode) && fnReturnsSource(d.fnNode)) {
        sourceFnNodes.add(d.fnNode);
        localFactoryNames.add(d.name);
        changed = true;
      }
    }
    // 函数声明返回源码
    walk(sf, (n) => {
      if (ts.isFunctionDeclaration(n) && n.body && !sourceFnNodes.has(n) && fnReturnsSource(n)) {
        sourceFnNodes.add(n);
        changed = true;
      }
    });

    // 赋值左值同步：`x = src` / `x = y.slice(...)`
    walk(sf, (n) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
        const d = resolveIdent(n.left);
        if (d && !d.isImport) markSource(d, exprIsSlice(n.right) || (d.isSlice && exprIsSource(n.right)));
      }
    });

    // 调用点实参 → 函数形参（仅已知函数声明/箭头函数）
    walk(sf, (n) => {
      if (!ts.isCallExpression(n) || !n.arguments.length) return;
      const ex = n.expression;
      let fnNode = null;
      if (ts.isIdentifier(ex)) {
        const rec = resolveIdent(ex);
        if (rec && rec.fnNode) fnNode = rec.fnNode;
      }
      if (!fnNode) return;
      const fscope = scopeMap.get(fnNode);
      if (!fscope) return;
      n.arguments.forEach((arg, i) => {
        if (exprIsSource(arg)) {
          const pd = fscope.fnParamDecls[i];
          if (pd) markSource(pd, exprIsSlice(arg));
        }
      });
    });

    if (!changed) break;
  }

  // ---- 3. 极性判定：判断一次源码匹配在 if-throw 断言中的语义 ----
  const containsThrow = (node) => {
    let has = false;
    walk(node, (n) => { if (ts.isThrowStatement(n)) has = true; });
    return has;
  };

  function polarity(matchNode) {
    let cur = matchNode;
    let negated = false;
    let p = cur.parent;
    while (p) {
      if (ts.isParenthesizedExpression(p)) { cur = p; p = p.parent; continue; }
      if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) {
        negated = !negated; cur = p; p = p.parent; continue;
      }
      if (ts.isBinaryExpression(p)) {
        const op = p.operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
          cur = p; p = p.parent; continue;
        }
        // indexOf 比较
        const exprText = matchNode.expression.name.text;
        if (exprText === 'indexOf') {
          const right = p.right.getText(sf).replace(/\s/g, '');
          const isLeft = p.left.getStart(sf) <= matchNode.getStart(sf) && matchNode.getEnd(sf) <= p.left.getEnd(sf);
          if (isLeft) {
            let condOnMissing = null;
            if ((op === ts.SyntaxKind.LessThanToken && right === '0') || (op === ts.SyntaxKind.LessThanEqualsToken && right === '-1')
              || ((op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsEqualsToken) && right === '-1')) {
              condOnMissing = true; // 条件成立＝缺失
            } else if ((op === ts.SyntaxKind.GreaterThanEqualsToken && right === '0') || (op === ts.SyntaxKind.GreaterThanToken && right === '-1')
              || ((op === ts.SyntaxKind.ExclamationEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) && right === '-1')) {
              condOnMissing = false; // 条件成立＝存在
            }
            if (condOnMissing !== null) {
              const condTrueMeansMissing = negated ? !condOnMissing : condOnMissing;
              // 找到所在 if 条件
              let q = p.parent;
              while (q && !ts.isIfStatement(q)) {
                if (!ts.isParenthesizedExpression(q) && !(ts.isBinaryExpression(q) && (q.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || q.operatorToken.kind === ts.SyntaxKind.BarBarToken))) return 'unknown';
                q = q.parent;
              }
              if (!q || q.expression.getStart(sf) > p.getStart(sf) || p.getEnd(sf) > q.expression.getEnd(sf)) return 'unknown';
              if (!containsThrow(q.thenStatement)) return 'unknown';
              return condTrueMeansMissing ? 'must' : 'ban';
            }
          }
        }
        return 'unknown';
      }
      if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) return 'unknown'; // .length 等计数守卫
      if (ts.isIfStatement(p)) {
        if (p.expression.getStart(sf) > matchNode.getStart(sf) || matchNode.getEnd(sf) > p.expression.getEnd(sf)) return 'unknown';
        if (!containsThrow(p.thenStatement)) return 'unknown';
        return negated ? 'must' : 'ban';
      }
      return 'unknown';
    }
    return 'unknown';
  }

  const hits = [];
  const record = (node, kind, needle, isSlice) => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push({ line: lc.line + 1, col: lc.character + 1, kind, needle: needle.slice(0, 60), slice: !!isSlice });
  };

  walk(sf, (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
    const method = n.expression.name.text;
    const recv = n.expression.expression;

    // srcVar.includes(...) / srcVar.indexOf(...)
    if ((method === 'includes' || method === 'indexOf') && ts.isIdentifier(recv)) {
      const rec = resolveIdent(recv);
      if (!rec || !rec.isSource) return;
      const lit = staticString(n.arguments[0]);
      if (lit === null) return; // 动态 needle 不计
      const pol = polarity(n);
      if (pol !== 'must') return;
      const slice = !!rec.isSlice;
      if (!slice && isBClassConstant(lit)) return; // 纯接口/存储键常量契约豁免
      record(n, method, lit, slice);
      return;
    }

    // /re/.test(srcVar)
    if (method === 'test' && ts.isRegularExpressionLiteral(recv) && n.arguments[0] && ts.isIdentifier(n.arguments[0])) {
      const rec = resolveIdent(n.arguments[0]);
      if (!rec || !rec.isSource) return;
      if (polarity(n) !== 'must') return;
      record(n, 're.test', recv.getText(sf), rec.isSlice);
      return;
    }

    // !srcVar.match(/re/) / !srcVar.search(/re/)（极性在 if-throw 下判为 must 才计）
    if ((method === 'match' || method === 'search') && ts.isIdentifier(recv) && n.arguments[0] && ts.isRegularExpressionLiteral(n.arguments[0])) {
      const rec = resolveIdent(recv);
      if (!rec || !rec.isSource) return;
      if (polarity(n) !== 'must') return;
      record(n, method, n.arguments[0].getText(sf), rec.isSlice);
    }
  });

  return hits;
}

function collectSmokeFiles(root) {
  const dir = path.join(root, 'scripts', 'frontend_smoke');
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const rec = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === 'archive' || e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) rec(full);
      else if (e.isFile() && e.name.endsWith('.mjs') && e.name !== '_runner.mjs') out.push(full);
    }
  };
  rec(dir);
  return out;
}

function runSelfTest() {
  const runnerText = [
    "export const code = fs.readFileSync('src/static/dist/app.js', 'utf8');",
    "export const readJs = (p) => fs.readFileSync('src/static/js/' + p, 'utf8');",
    "export const bundleSource = () => JSON.parse(fs.readFileSync('src/static/dist/app.js.map', 'utf8')).sourcesContent[0];",
    "export const readCss = (p) => fs.readFileSync('src/static/css/a.css', 'utf8');",
  ].join('\n');
  const helpers = analyzeRunnerHelpers(runnerText);
  const cases = [
    {
      name: '源码存在性字面/函数调用/正则存在断言计 C；禁用守卫、API/存储键常量、CSS 与运行时不计',
      code: [
        "import { code, readJs, readCss } from './_runner.mjs';",
        "import fs from 'node:fs';",
        "check('c', () => {",
        "  const src = fs.readFileSync('src/server/a.py', 'utf8');",
        "  if (!src.includes('def _internal_fn(x):')) throw new Error('x');", // C1
        "  if (src.indexOf('_helper(1, 2)') < 0) throw new Error('x');", // C2
        "  if (!/const\s+_x\s*=/.test(src)) throw new Error('x');", // C3
        "  if (!src.match(/function _y\(/)) throw new Error('x');", // C4
        "  if (src.includes('Object.keys(localStorage')) throw new Error('ban');", // 禁用守卫豁免
        "  if (!src.includes('/api/kv/foo')) throw new Error('api');", // B 类 API 豁免
        "  if (!src.includes(\"'/api/families/suggestions'\")) throw new Error('api inner quotes');", // B 类内层引号豁免
        "  if (!src.includes('phymathia_my_key')) throw new Error('key');", // B 类存储键豁免
        "  if (!code.includes('_privateHelper')) throw new Error('bundle source');", // C5（_runner code）
        "  const js = readJs('foo.js');",
        "  const seg = js.slice(0, 100);",
        "  if (!seg.includes('/api/foo')) throw new Error('window api in slice still C');", // C6（切片窗口不豁免 API）
        "  const css = readCss('src/static/css/a.css');",
        "  if (!css.includes('.foo')) throw new Error('css exempt');", // CSS 豁免
        "  const html = renderHtml();",
        "  if (!html.includes('<b>hi</b>')) throw new Error('dom exempt');", // 运行时 HTML 豁免
        "  if (src.includes('/phymathia_graph_/.test') ) throw new Error('ban');",
        "});",
      ].join('\n'),
      expected: 6,
    },
    {
      name: '形参遮蔽外层源码 code 不误判；源码作实参传入形参则识别为源码',
      code: [
        "import { code } from './_runner.mjs';",
        "const checkMsg = (code) => { if (!code.includes('verdict')) throw new Error('msg contract'); };", // 形参遮蔽 code（未接源码实参时豁免）
        "checkMsg(getRuntimeMsg());",
        "function assertHelper(text) { if (!text.includes('_innerCall()')) throw new Error('src'); }", // C1（text 被源码实参绑定）
        "assertHelper(code);",
      ].join('\n'),
      expected: 1,
    },
    {
      name: '位置不在 if 条件内、分支不 throw 的源码判断不计',
      code: [
        "import { code } from './_runner.mjs';",
        "if (!code.includes('x')) { console.log('soft'); }", // 非 throw 分支
        "const flag = code.includes('y');", // 变量赋值非 if-throw
        "if (flag) throw new Error('flag');", // flag 是布尔不是源码变量
      ].join('\n'),
      expected: 0,
    },
  ];

  let failed = 0;
  for (const c of cases) {
    const hits = scanSourceText(c.code, { runnerFactories: helpers.factories, runnerValues: helpers.values });
    const ok = hits.length === c.expected;
    console.log(`  ${ok ? '✓' : '❌'} ${c.name}：期望 ${c.expected}，实得 ${hits.length}`);
    if (!ok) {
      failed++;
      console.log('     明细：', JSON.stringify(hits, null, 2));
    }
  }
  if (failed) { console.error(`[source-assertions] 自测失败 ${failed} 项`); process.exit(1); }
  console.log('[source-assertions] 自测全部通过（3/3）');
  process.exit(0);
}

function main() {
  if (argv.includes('--self-test')) runSelfTest();

  const runnerAbs = path.join(ROOT, 'scripts', 'frontend_smoke', '_runner.mjs');
  const helpers = fs.existsSync(runnerAbs)
    ? analyzeRunnerHelpers(fs.readFileSync(runnerAbs, 'utf8'))
    : { factories: [], values: [] };

  const current = {};
  const details = {};
  let total = 0;
  for (const abs of collectSmokeFiles(ROOT)) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    const hits = scanSourceText(fs.readFileSync(abs, 'utf8'), { fileName: abs, runnerFactories: helpers.factories, runnerValues: helpers.values });
    if (hits.length) {
      current[rel] = hits.length;
      details[rel] = hits;
      total += hits.length;
    }
  }

  const baselinePath = baselinePathFor(ROOT);

  if (argv.includes('--update')) {
    const exists = fs.existsSync(baselinePath);
    const prev = exists
      ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
      : { version: 1, files: {} };
    const prevTotal = Object.values(prev.files || {}).reduce((a, b) => a + b, 0);
    if (exists && total > prevTotal) {
      console.error(`[source-assertions] 拒绝 --update：C 类源码字面断言总数从 ${prevTotal} 涨到 ${total}（只减不增）。`);
      console.error('  → 触碰处请迁行为/接口测试或改用「禁止出现 X」守卫；确为文件拆分迁移同名计数请人工核对。');
      process.exit(1);
    }
    const next = { version: 1, files: Object.fromEntries(Object.entries(current).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
    fs.writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    console.log(`✓ [source-assertions] 基线已收紧更新：${prevTotal} → ${total}（文件 ${Object.keys(current).length} 个）`);
    process.exit(0);
  }

  if (!fs.existsSync(baselinePath)) {
    console.error(`[source-assertions] 缺少基线 ${BASELINE_REL}（请先运行 --update 生成）`);
    process.exit(2);
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const baseFiles = baseline.files || {};
  const baseTotal = Object.values(baseFiles).reduce((a, b) => a + b, 0);

  const over = [];
  for (const [rel, count] of Object.entries(current)) {
    const limit = baseFiles[rel] || 0;
    if (count > limit) over.push({ rel, count, limit });
  }
  const decreased = [];
  for (const [rel, limit] of Object.entries(baseFiles)) {
    const count = current[rel] || 0;
    if (count < limit) decreased.push({ rel, count, limit });
  }

  if (argv.includes('--report')) {
    for (const [rel, list] of Object.entries(details)) {
      for (const h of list) console.log(`  ${rel}:${h.line}:${h.col}  ${h.kind}(${JSON.stringify(h.needle)})${h.slice ? ' [窗口切片]' : ''}`);
    }
  }

  if (over.length || total > baseTotal) {
    console.error(`[source-assertions] ✗ 冻结 C 类源码字面断言新增（T221 丙）：当前 ${total} 处 / 基线 ${baseTotal} 处`);
    for (const o of over) {
      console.error(`  ❌ ${o.rel}: ${o.limit} → ${o.count}（超出 ${o.count - o.limit} 处）`);
      for (const h of details[o.rel] || []) {
        console.error(`     ${o.rel}:${h.line}  ${h.kind}(${JSON.stringify(h.needle)})${h.slice ? ' [窗口切片]' : ''}`);
      }
    }
    if (!over.length && total > baseTotal) {
      console.error(`  ❌ 总处数超出基线（${baseTotal} → ${total}），但无单文件超基线？请检查基线数据是否损坏。`);
    }
    console.error('  处理口径：触碰处顺手迁「沙箱/函数行为或接口响应」断言（丙方案），或改成 A 类「禁止出现 X」守卫；');
    console.error('  纯 /api/... 路由与 phymathia_* 存储键常量契约不计 C。迁移减少存量后可跑 --update 收紧基线（勿手动调高基线）。');
    process.exit(1);
  }

  console.log(`✓ [source-assertions] T221 丙冻结检查通过：C 类源码字面断言 ${total}/${baseTotal} 处（${Object.keys(current).length} 个冒烟文件），0 新增`);
  if (decreased.length) {
    console.log(`  提示：${decreased.map(d => `${d.rel} ${d.limit}→${d.count}`).join('、')} 已减少，可运行 node scripts/gates/check_source_assertions.mjs --update 收紧基线`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
