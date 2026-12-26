import { parse } from 'acorn';

// Decode DWR's data assignments through a restricted AST; never evaluate server JavaScript.
export function decodeDwr(source: string): any {
  if (source.length > 2_000_000) {
    throw new Error('To Do 响应超过解析上限。');
  }

  const ast = parse(source, { ecmaVersion: 2022 });
  const variables = new Map<string, any>();
  let budget = 100_000;
  let result: any;
  let callbacks = 0;

  const fail = (): never => {
    throw new Error('无法识别 To Do 数据格式，未执行返回的脚本。');
  };

  const name = (raw: unknown): string => {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      return fail();
    }
    const key = String(raw);
    if (['__proto__', 'prototype', 'constructor'].includes(key)) {
      return fail();
    }
    return key;
  };

  function value(n: any, depth = 0): any {
    if (--budget < 0 || depth > 40 || !n) {
      return fail();
    }
    switch (n.type) {
      case 'Literal': {
        if (
          n.regex ||
          n.bigint ||
          !['string', 'number', 'boolean', 'object'].includes(typeof n.value)
        ) {
          return fail();
        }
        return n.value;
      }
      case 'Identifier': {
        if (!variables.has(n.name)) {
          return fail();
        }
        return variables.get(n.name);
      }
      case 'UnaryExpression': {
        if (
          n.operator !== '-' ||
          n.argument.type !== 'Literal' ||
          typeof n.argument.value !== 'number'
        ) {
          return fail();
        }
        return -n.argument.value;
      }
      case 'ObjectExpression': {
        const object = Object.create(null);
        for (const p of n.properties) {
          if (
            p.type !== 'Property' ||
            p.kind !== 'init' ||
            p.method ||
            p.computed ||
            p.shorthand
          ) {
            return fail();
          }
          const propKey = name(p.key.type === 'Identifier' ? p.key.name : p.key.value);
          object[propKey] = value(p.value, depth + 1);
        }
        return object;
      }
      case 'ArrayExpression': {
        return n.elements.map((e: any) => value(e, depth + 1));
      }
      case 'NewExpression': {
        if (
          n.callee.type !== 'Identifier' ||
          n.callee.name !== 'Date' ||
          n.arguments.length !== 1
        ) {
          return fail();
        }
        const timestamp = value(n.arguments[0], depth + 1);
        if (
          typeof timestamp !== 'number' ||
          !Number.isFinite(timestamp) ||
          Math.abs(timestamp) > 8.64e15
        ) {
          return fail();
        }
        return new Date(timestamp);
      }
      default:
        return fail();
    }
  }

  function method(n: any): string | undefined {
    if (
      n?.type !== 'MemberExpression' ||
      n.computed ||
      n.object?.type !== 'MemberExpression' ||
      n.object.computed ||
      n.object.object?.type !== 'Identifier' ||
      n.object.object.name !== 'dwr' ||
      n.object.property.name !== 'engine'
    ) {
      return undefined;
    }
    return n.property.name;
  }

  for (const [i, statement] of ast.body.entries()) {
    const s: any = statement;
    if (--budget < 0) {
      return fail();
    }
    // Standard DWR anti-script-tag prefix, not executable data.
    if (
      i === 0 &&
      s.type === 'ThrowStatement' &&
      s.argument.type === 'Literal' &&
      s.argument.value === 'allowScriptTagRemoting is false.'
    ) {
      continue;
    }

    if (s.type === 'VariableDeclaration') {
      for (const d of s.declarations) {
        if (
          d.id.type !== 'Identifier' ||
          !/^s\d+$/.test(d.id.name) ||
          variables.has(d.id.name)
        ) {
          return fail();
        }
        variables.set(d.id.name, value(d.init));
      }
    } else if (
      s.type === 'ExpressionStatement' &&
      s.expression.type === 'AssignmentExpression'
    ) {
      const a = s.expression;
      if (
        a.operator !== '=' ||
        a.left.type !== 'MemberExpression' ||
        a.left.object.type !== 'Identifier' ||
        !variables.has(a.left.object.name)
      ) {
        return fail();
      }
      const target = variables.get(a.left.object.name);
      const property = name(a.left.computed ? value(a.left.property) : a.left.property.name);
      if (!target || typeof target !== 'object' || target instanceof Date) {
        return fail();
      }
      if (
        Array.isArray(target) &&
        (!/^(0|[1-9]\d*)$/.test(property) || Number(property) > 50_000)
      ) {
        return fail();
      }
      target[property] = value(a.right);
    } else if (s.type === 'ExpressionStatement' && s.expression.type === 'CallExpression') {
      const call = s.expression;
      const called = method(call.callee);
      if (called === '_remoteHandleException' || called === '_remoteHandleBatchException') {
        throw new Error('Blackboard To Do 接口报告错误，未返回完整数据。');
      }
      if (
        called !== '_remoteHandleCallback' ||
        call.arguments.length !== 3 ||
        value(call.arguments[0]) !== '0' ||
        value(call.arguments[1]) !== '0' ||
        ++callbacks !== 1
      ) {
        return fail();
      }
      result = value(call.arguments[2]);
    } else {
      return fail();
    }
  }

  if (callbacks !== 1 || !result || typeof result !== 'object') {
    return fail();
  }
  return result;
}
