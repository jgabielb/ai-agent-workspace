import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownContent } from '../src/MarkdownContent.js';

test('Markdown outputs render headings, lists, tables, and safe links without executing raw HTML', () => {
  const html = renderToStaticMarkup(<MarkdownContent text={'# Report\n\n- **Idea**\n\n| Cost | Status |\n| --- | --- |\n| Low | Ready |\n\n[Source](https://example.com)\n\n[Bad](javascript:alert(1))\n\n<script>alert(1)</script>'} />);
  assert.match(html, /<h1>Report<\/h1>/);
  assert.match(html, /<strong>Idea<\/strong>/);
  assert.match(html, /<table>/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /<script>/i);
});

test('Mermaid fences enter the diagram renderer instead of appearing as plain source', () => {
  const html = renderToStaticMarkup(<MarkdownContent text={'```mermaid\nflowchart TD\n  CEO --> Research\n```'} />);
  assert.match(html, /Rendering diagram/);
  assert.doesNotMatch(html, /language-mermaid/);
});
