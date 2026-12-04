import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isValidElement, useEffect, useState, type ReactElement, type ReactNode } from 'react';

function MermaidDiagram({ source }: { source: string }) {
  const [svg, setSvg] = useState(''); const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setSvg(''); setFailed(false);
    void import('mermaid').then(async ({ default: mermaid }) => {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral' });
      const result = await mermaid.render('diagram-' + crypto.randomUUID(), source);
      if (active) setSvg(result.svg);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [source]);
  if (failed) return <div><p>Diagram could not be rendered; showing its source.</p><pre><code>{source}</code></pre></div>;
  return svg ? <div className="markdown-diagram" role="img" aria-label="Mermaid diagram" dangerouslySetInnerHTML={{ __html: svg }} /> : <p>Rendering diagram…</p>;
}

export function MarkdownContent({ text }: { text: string }) {
  return <div className="markdown-content"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
    a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
    pre: ({ children }) => {
      if (isValidElement(children)) {
        const code = children as ReactElement<{ className?: string; children?: ReactNode }>;
        if (code.props.className?.split(' ').includes('language-mermaid') && typeof code.props.children === 'string') return <MermaidDiagram source={code.props.children} />;
      }
      return <pre>{children}</pre>;
    },
  }}>{text}</ReactMarkdown></div>;
}
