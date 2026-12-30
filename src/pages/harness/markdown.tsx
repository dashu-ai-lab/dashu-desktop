import { useRef, useState, type ComponentPropsWithoutRef } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function CopyText({ getText, label }: { getText: () => string; label: string }) {
  const [state, setState] = useState('');
  return (
    <button
      className="subtle"
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(getText());
          setState('已复制');
        } catch {
          setState('复制失败，请手动复制');
        }
      }}
    >
      {state || label}
    </button>
  );
}

function ReplyCode({ children }: ComponentPropsWithoutRef<'pre'>) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="chat-code">
      <CopyText label="复制代码" getText={() => ref.current?.textContent ?? ''} />
      <pre ref={ref}>{children}</pre>
    </div>
  );
}

export const markdownComponents = {
  pre: ReplyCode,
  // Model-controlled content must not fetch images or navigate the desktop window.
  img: ({ alt }: ComponentPropsWithoutRef<'img'>) => (
    <span>［图片未加载{alt ? `：${alt}` : ''}］</span>
  ),
  a: ({ children }: ComponentPropsWithoutRef<'a'>) => (
    <span className="chat-link-text">{children}</span>
  ),
  table: ({ children }: ComponentPropsWithoutRef<'table'>) => (
    <div className="chat-table">
      <table>{children}</table>
    </div>
  ),
};

export function ChatMarkdown({ children }: { children: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={markdownComponents} skipHtml>
      {children}
    </Markdown>
  );
}
