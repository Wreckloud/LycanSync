import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeTypes, type TemplateChildNode } from '@vue/compiler-dom';
import { parse } from '@vue/compiler-sfc';
import { expect, it } from 'vitest';

it('设置开关的整行、标题和说明不能代替右侧开关响应点击', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const violations: string[] = [];
  let rows = 0;
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.vue')) continue;
    const source = readFileSync(join(root, file), 'utf8');
    if (!source.includes('settings-toggle')) continue;
    const template = parse(source, { filename: file }).descriptor.template!;
    function visit(nodes: TemplateChildNode[], inRow = false) {
      for (const node of nodes) {
        if (node.type !== NodeTypes.ELEMENT) continue;
        const row = node.props.some(prop => prop.type === NodeTypes.ATTRIBUTE && prop.name === 'class'
          && prop.value?.content.split(/\s+/).includes('settings-toggle'));
        if (row) rows++;
        // 音效行另有试听按钮和选择框，保留这些独立控件的操作。
        const passive = row || (inRow && !['input', 'button', 'select'].includes(node.tag));
        if (passive && (node.tag === 'label' || node.props.some(prop => prop.type === NodeTypes.DIRECTIVE
          && prop.name === 'on' && prop.arg?.type === NodeTypes.SIMPLE_EXPRESSION && prop.arg.content === 'click'))) {
          violations.push(`${file}:${node.loc.start.line} <${node.tag}>`);
        }
        visit(node.children, passive);
      }
    }
    visit(template.ast!.children);
  }
  expect(rows).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});
