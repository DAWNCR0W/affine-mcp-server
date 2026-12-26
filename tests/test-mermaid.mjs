import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MAX_MERMAID_SOURCE_LENGTH, MermaidParseError, parseMermaid } from '../dist/mermaid.js';

test('the documented flowchart and mindmap import as connected diagrams', () => {
  const guide = readFileSync(new URL('../docs/mermaid.md', import.meta.url), 'utf8');
  const examples = Array.from(guide.matchAll(/```mermaid\s+([\s\S]*?)```/g), ([, source]) => parseMermaid(source));
  assert.ok(examples.length >= 2);
  for (const diagram of examples) {
    assert.ok(diagram.nodes.length > 1);
    assert.ok(diagram.edges.length >= diagram.nodes.length - 1);
  }
});

function rejects(source, code, line) {
  assert.throws(() => parseMermaid(source), error => {
    assert.ok(error instanceof MermaidParseError);
    assert.equal(error.code, code, error.message);
    assert.equal(error.line, line, error.message);
    return true;
  });
}

test('parses Korean labels, decisions, both edge label formats, and node declarations in source order', () => {
  const source = [
    '```mermaid',
    '%% Example',
    'flowchart LR',
    '  시작(["출발편 등록"]) --> 승인{"배정 완료?"}',
    '  승인 -->|"예 | 다음 단계"| 완료((예약 열기))',
    '  승인 -- 아니오 --> 기사[기사 확인] --- 차량[차량 확인]',
    '  차량 --> 차량',
    '  시작["출발편 등록 (수정)"]; 승인 --> 완료',
    '```',
  ].join('\r\n');
  const graph = parseMermaid(source);
  assert.deepEqual(graph, {
    kind: 'flowchart', direction: 'LR',
    nodes: [
      { id: '시작', label: '출발편 등록 (수정)', shape: 'rectangle' },
      { id: '승인', label: '배정 완료?', shape: 'diamond' },
      { id: '완료', label: '예약 열기', shape: 'ellipse' },
      { id: '기사', label: '기사 확인', shape: 'rectangle' },
      { id: '차량', label: '차량 확인', shape: 'rectangle' },
    ],
    edges: [
      { source: '시작', target: '승인', directed: true },
      { source: '승인', target: '완료', label: '예 | 다음 단계', directed: true },
      { source: '승인', target: '기사', label: '아니오', directed: true },
      { source: '기사', target: '차량', directed: false },
      { source: '차량', target: '차량', directed: true },
      { source: '승인', target: '완료', directed: true },
    ],
  });
  assert.deepEqual(parseMermaid(source), graph);
});

test('accepts each direction, declaration-only nodes, implicit IDs and semicolon-separated statements', () => {
  for (const [header, direction] of [['graph', 'TB'], ['graph TD', 'TB'], ['flowchart TB', 'TB'], ['flowchart BT', 'BT'], ['flowchart RL', 'RL']]) {
    const graph = parseMermaid(`${header}; 접수(시작); build-2; 접수-->|검사|build-2 %% comment`);
    assert.equal(graph.direction, direction);
    assert.deepEqual(graph.nodes, [
      { id: '접수', label: '시작', shape: 'rounded' },
      { id: 'build-2', label: 'build-2', shape: 'rectangle' },
    ]);
    assert.deepEqual(graph.edges, [{ source: '접수', target: 'build-2', label: '검사', directed: true }]);
  }
});

test('preserves punctuation and URL-like content in literal labels', () => {
  const graph = parseMermaid(String.raw`flowchart TB
    A["결과[1]; x < 20; \"재확인\""] -- "확인; 완료" --- B[https://example.test/p]
    B ---|분기| C`);
  assert.equal(graph.nodes[0].label, '결과[1]; x < 20; "재확인"');
  assert.equal(graph.nodes[1].label, 'https://example.test/p');
  assert.deepEqual(graph.edges, [
    { source: 'A', target: 'B', label: '확인; 완료', directed: false },
    { source: 'B', target: 'C', label: '분기', directed: false },
  ]);
  assert.ok(!JSON.stringify(graph).includes('href'));
});

test('translates an indented mindmap with repeated plain text into a single-root graph', () => {
  const graph = parseMermaid(`mindmap
  root((계획))
    first[조사]
      검토
    구현 개발
      검토
  `);
  assert.deepEqual(graph, {
    kind: 'mindmap', direction: 'LR',
    nodes: [
      { id: 'root', shape: 'ellipse', label: '계획' },
      { id: 'first', shape: 'rectangle', label: '조사' },
      { id: 'mindmap-node:4', shape: 'rectangle', label: '검토' },
      { id: 'mindmap-node:5', shape: 'rectangle', label: '구현 개발' },
      { id: 'mindmap-node:6', shape: 'rectangle', label: '검토' },
    ],
    edges: [
      { source: 'root', target: 'first', directed: false },
      { source: 'first', target: 'mindmap-node:4', directed: false },
      { source: 'root', target: 'mindmap-node:5', directed: false },
      { source: 'mindmap-node:5', target: 'mindmap-node:6', directed: false },
    ],
  });
});

test('handles inline comments and rejects directives on plain mindmap labels while preserving valid content', () => {
  const graph = parseMermaid([
    'mindmap',
    '  root %% root comment',
    '    Child%%tight comment',
    '    Visit https://example.test/a%20b (50%) %% <b>ignored</b>',
    '    Task %% note:::ignored',
    '    "Quoted %% literal" %% trailing',
    '    Named[Shaped %% literal] %% trailing',
    '    Comment %% mentions %%{init: {}}%%',
  ].join('\n'));
  assert.deepEqual(graph.nodes.map(node => node.label), [
    'root',
    'Child',
    'Visit https://example.test/a%20b (50%)',
    'Task',
    'Quoted %% literal',
    'Shaped %% literal',
    'Comment',
  ]);
  rejects('mindmap\n  root\n    Child %%{init: {}}%%', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    Child%%{init: {}}%%', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    Task:::urgent %% trailing', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    "Quoted" %%{init: {}}%%', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    Named[Shaped] %%{init: {}}%%', 'UNSUPPORTED_SYNTAX', 3);
});

test('returns line-specific errors before accepting render directives or unsupported grammar', () => {
  rejects(null, 'INVALID_SYNTAX');
  rejects('sequenceDiagram\n A->>B: hello', 'UNSUPPORTED_DIAGRAM', 1);
  rejects('%%{init: {}}%%\nflowchart TB\n  A', 'UNSUPPORTED_SYNTAX', 1);
  for (const line of [
    'click A "https://example.test/"', 'subgraph Admin', 'style A fill:#ff0', 'A:::klass',
    'A --> B & C', 'A -.-> B', 'A <--> B', 'A ----> B', 'A ---oB', 'A ==> B',
    'A[(DB)]', 'A{{Hexagon}}', 'A["<b>html</b>"]', 'A["`Markdown`"]', 'A["[label](https://example.test/)"]',
  ]) {
    rejects(`flowchart TD\n${line}`, 'UNSUPPORTED_SYNTAX', 2);
  }
  rejects('mindmap\n  root\n    ::icon(fa fa-book)', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    Task:::urgent', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    Task["Do work"]:::urgent', 'UNSUPPORTED_SYNTAX', 3);
  rejects('mindmap\n  root\n    "Task":::urgent', 'UNSUPPORTED_SYNTAX', 3);
  assert.deepEqual(parseMermaid('mindmap\nroot\n  "Task:::literal"\n  Named["Task:::literal"]').nodes.map(node => node.label), [
    'root', 'Task:::literal', 'Task:::literal',
  ]);
  rejects('mindmap\n\troot', 'UNSUPPORTED_SYNTAX', 2);
  rejects('mindmap\nroot\nsecond root', 'INVALID_SYNTAX', 3);
  rejects('mindmap\nroot((label))\n  root[duplicate]', 'INVALID_SYNTAX', 3);
  rejects('flowchart UP\nA', 'INVALID_SYNTAX', 1);
  rejects('flowchart LR\nA[unfinished', 'INVALID_SYNTAX', 2);
  rejects('flowchart LR\nA -->', 'INVALID_SYNTAX', 2);
  rejects('flowchart LR\nA\x00', 'INVALID_SYNTAX', 2);
  rejects('```mermaid\nflowchart LR\nA', 'INVALID_SYNTAX', 1);
  rejects('graph TB\n%% no nodes', 'EMPTY_DIAGRAM', 1);
  rejects('   ', 'EMPTY_DIAGRAM');
});

test('rejects source length, line count, text bounds, graph size and outline depth limits', () => {
  rejects('x'.repeat(MAX_MERMAID_SOURCE_LENGTH + 1), 'LIMIT_EXCEEDED');
  rejects('flowchart LR\n' + '\n'.repeat(1_000), 'LIMIT_EXCEEDED');
  rejects('flowchart LR\nA[' + '가'.repeat(501) + ']', 'LIMIT_EXCEEDED', 2);
  rejects('flowchart LR\n' + 'I'.repeat(121), 'LIMIT_EXCEEDED', 2);
  rejects(['flowchart LR', ...Array.from({ length: 101 }, (_, index) => `node${index}`)].join('\n'), 'LIMIT_EXCEEDED', 102);
  rejects(['flowchart LR', ...Array.from({ length: 201 }, () => 'A --> B')].join('\n'), 'LIMIT_EXCEEDED', 202);
  rejects(['mindmap', ...Array.from({ length: 33 }, (_, index) => ' '.repeat(index) + 'Topic')].join('\n'), 'LIMIT_EXCEEDED', 34);
  const source = ['flowchart LR', ...Array.from({ length: 100 }, (_, index) => `node${index}`), ...Array.from({ length: 200 }, () => 'node1 --> node2')].join('\n');
  const graph = parseMermaid(source);
  assert.equal(graph.nodes.length, 100);
  assert.equal(graph.edges.length, 200);
});
