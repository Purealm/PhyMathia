#!/usr/bin/env node
/**
 * messages 直传调用点数量棘轮（C-4-1 方案甲 · 步骤 08 / L5-39）
 *
 * 背景：C-4-1 要求前端辅助功能逐步迁入后端打包台；过渡期后端仍兼容
 * `messages` 直传旧格式，但这类调用点数量只减不增（白名单辅助任务表属步骤 10）。
 *
 * 口径：扫描 `src/static/js/*.js` 里所有真正把 `messages` 载荷发给
 * `/api/models/chat` 的调用：
 *   1. `proxyChatWithModel(model, <payload>, ...)` 的第 2 参；
 *   2. `fetch('/api/models/chat', { ... body: JSON.stringify(<payload>) ... })`；
 * 载荷可以是对象字面量、同文件标识符、箭头/函数返回值或 IIFE 构造结果。
 * `models.js` / `viz-preview-phi.js` 的传输层实现不是调用点，跳过。
 *
 * 数量按「载荷构造位置」去重计数（例如 buildBody 被调用两次只算一处构造点），
 * 基线 17：只减不增；新增即失败。收紧基线请下调 BASELINE。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const JS_DIR = path.join(ROOT, 'src', 'static', 'js');
const BASELINE = 15;
const SKIP_FILES = new Set(['models.js', 'viz-preview-phi.js']);

function hasMessagesProperty(obj) {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return false;
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
      const name = prop.name;
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'messages') {
        return true;
      }
    }
  }
  return false;
}

function unwrap(expr) {
  let cur = expr;
  while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur))) {
    cur = cur.expression;
  }
  return cur;
}

function lineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function findDeclarationInScope(identNode, sf) {
  const name = identNode.text;
  let cur = identNode.parent;
  while (cur) {
    // 找到最近的函数/箭头/源文件容器，在其直接子树里找同名变量/函数声明
    const inFunction = ts.isFunctionLike(cur);
    const container = inFunction || ts.isSourceFile(cur);
    if (container) {
      let found = null;
      const visit = (node) => {
        if (!node) return;
        if (node.getStart() >= identNode.getStart()) return; // 只看使用点之前
        if (ts.isVariableDeclaration(node)
            && ts.isIdentifier(node.name)
            && node.name.text === name
            && node.initializer) {
          found = { kind: 'variable', node: node.initializer, decl: node };
        } else if (ts.isFunctionDeclaration(node)
            && node.name && node.name.text === name) {
          found = { kind: 'function', node, decl: node };
        } else {
          ts.forEachChild(node, visit);
        }
      };
      ts.forEachChild(cur, visit);
      if (found) return found;
      if (inFunction && cur !== sf) {
        // 箭头函数参数也可能是 helpers，但载荷一般不是参数
      }
    }
    cur = cur.parent;
  }
  return null;
}

function exprProducesMessages(expr, sf) {
  // 返回布尔：供 functionReturnsMessages 判断箭头表达式体是否产出带 messages 的对象
  return !!resolvePayload(expr, sf, new Set());
}

function functionReturnsMessages(fnNode) {
  // 箭头表达式体或函数体内是否构造/返回带 messages 键的对象
  if (ts.isArrowFunction(fnNode)) {
    const body = fnNode.body;
    if (ts.isBlock(body)) {
      return blockMentionsMessagesObject(body);
    }
    const b = unwrap(body);
    if (hasMessagesProperty(b)) return true;
    if (ts.isIdentifier(b)) {
      return exprProducesMessages(b, fnNode.getSourceFile(), fnNode);
    }
    return exprProducesMessages(body, fnNode.getSourceFile(), fnNode);
  }
  if (ts.isFunctionExpression(fnNode) || ts.isFunctionDeclaration(fnNode)) {
    if (fnNode.body) return blockMentionsMessagesObject(fnNode.body);
  }
  return false;
}

function blockMentionsMessagesObject(block) {
  let hit = false;
  const visit = (node) => {
    if (hit) return;
    if (ts.isObjectLiteralExpression(node) && hasMessagesProperty(node)) {
      hit = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(block, visit);
  return hit;
}

/**
 * 返回 { pos, viaDefinition } 若表达式最终产出带 messages 的请求载荷；否则 null。
 * viaDefinition=true 时 pos 取定义处（同一构造点被多次调用只算一处）。
 */
function resolvePayload(expr, sf, seen = new Set()) {
  const e = unwrap(expr);
  if (!e) return null;
  if (ts.isObjectLiteralExpression(e)) {
    return hasMessagesProperty(e) ? { pos: e.getStart(), viaDefinition: false } : null;
  }
  if (ts.isIdentifier(e)) {
    if (seen.has(e.text)) return null;
    seen.add(e.text);
    const decl = findDeclarationInScope(e, sf);
    if (!decl) return null;
    if (decl.kind === 'variable') {
      const init = unwrap(decl.node);
      // 变量是函数/箭头（如 const buildBody = imgs => ({ messages: ... })）
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        return functionReturnsMessages(init)
          ? { pos: decl.decl.getStart(), viaDefinition: true }
          : null;
      }
      const res = resolvePayload(init, sf, seen);
      if (res) return { ...res, pos: res.viaDefinition ? res.pos : decl.decl.getStart(), viaDefinition: true };
      return null;
    }
    if (decl.kind === 'function') {
      return functionReturnsMessages(decl.node)
        ? { pos: decl.decl.getStart(), viaDefinition: true }
        : null;
    }
    return null;
  }
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isFunctionDeclaration(e)) {
    return functionReturnsMessages(e) ? { pos: e.getStart(), viaDefinition: true } : null;
  }
  if (ts.isCallExpression(e)) {
    // IIFE：(() => { const payload = { messages: ... }; return ... })()
    const callee = unwrap(e.expression);
    if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
      return functionReturnsMessages(callee)
        ? { pos: e.getStart(), viaDefinition: true }
        : null;
    }
    // 调用辅助函数（如 buildBody(imgs)）
    if (ts.isIdentifier(callee)) {
      if (seen.has('call:' + callee.text)) return null;
      seen.add('call:' + callee.text);
      const decl = findDeclarationInScope(callee, sf);
      if (decl) {
        const node = decl.kind === 'function' ? decl.node : unwrap(decl.node);
        if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
          if (functionReturnsMessages(node)) {
            return { pos: decl.decl.getStart(), viaDefinition: true };
          }
        }
        if (decl.kind === 'variable') {
          const res = resolvePayload(decl.node, sf, seen);
          if (res) return { ...res, pos: decl.decl.getStart(), viaDefinition: true };
        }
      }
    }
    return null;
  }
  return null;
}

function fetchBodyExpr(call) {
  if (call.arguments.length < 2) return null;
  const init = unwrap(call.arguments[1]);
  if (!ts.isObjectLiteralExpression(init)) return null;
  for (const prop of init.properties) {
    if (ts.isPropertyAssignment(prop)
        && ((ts.isIdentifier(prop.name) && prop.name.text === 'body')
            || (ts.isStringLiteral(prop.name) && prop.name.text === 'body'))) {
      return unwrap(prop.initializer);
    }
  }
  return null;
}

function stringifyPayload(expr) {
  const e = unwrap(expr);
  if (!e) return null;
  if (ts.isCallExpression(e)
      && ts.isPropertyAccessExpression(e.expression)
      && ts.isIdentifier(e.expression.expression)
      && e.expression.expression.text === 'JSON'
      && e.expression.name.text === 'stringify'
      && e.arguments.length >= 1) {
    return e.arguments[0];
  }
  // body: JSON.stringify(payload) 之外的直接表达式（不常见）仍尝试解析
  return e;
}

function scanFile(filePath) {
  const fileName = path.basename(filePath);
  if (SKIP_FILES.has(fileName)) return [];
  const text = fs.readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const hits = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      // 1) proxyChatWithModel(model, payload, ...)
      if (ts.isIdentifier(callee) && callee.text === 'proxyChatWithModel') {
        const payloadArg = node.arguments[1];
        const res = payloadArg ? resolvePayload(payloadArg, sf) : null;
        if (res) {
          hits.push({
            file: fileName,
            line: lineOf(sf, res.pos),
            callLine: lineOf(sf, node.getStart()),
          });
        }
      }
      // 2) fetch('/api/models/chat', init)
      if (ts.isIdentifier(callee) && callee.text === 'fetch' && node.arguments.length >= 1) {
        const urlArg = unwrap(node.arguments[0]);
        if (ts.isStringLiteral(urlArg) && urlArg.text === '/api/models/chat') {
          const bodyExpr = fetchBodyExpr(node);
          const payload = bodyExpr ? stringifyPayload(bodyExpr) : null;
          const res = payload ? resolvePayload(payload, sf) : null;
          if (res) {
            hits.push({
              file: fileName,
              line: lineOf(sf, res.pos),
              callLine: lineOf(sf, node.getStart()),
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

const jsFiles = fs.readdirSync(JS_DIR)
  .filter((f) => f.endsWith('.js'))
  .sort();
if (!jsFiles.length) {
  console.error('[messages-direct] src/static/js 为空，扫描失败');
  process.exit(2);
}

const raw = [];
for (const f of jsFiles) raw.push(...scanFile(path.join(JS_DIR, f)));

// 按 (file, line) 去重：同一构造点被多处调用算一处
const unique = new Map();
for (const hit of raw) {
  const key = `${hit.file}:${hit.line}`;
  if (!unique.has(key)) unique.set(key, hit);
}
const sites = [...unique.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

if (process.argv.includes('--list')) {
  for (const s of sites) {
    console.log(`${s.file}:${s.line}${s.callLine !== s.line ? ` (call @${s.callLine})` : ''}`);
  }
  console.log(`total=${sites.length} baseline=${BASELINE}`);
}

if (sites.length > BASELINE) {
  console.error(`[messages-direct] messages 直传调用点从基线 ${BASELINE} 上涨到 ${sites.length}（C-4-1 只减不增）。`);
  for (const s of sites) {
    console.error(`  - ${s.file}:${s.line}${s.callLine !== s.line ? ` (call @${s.callLine})` : ''}`);
  }
  process.exit(1);
}
console.log(`[messages-direct] messages 直传构造点 ${sites.length}/${BASELINE}（只减不增） ok`);
