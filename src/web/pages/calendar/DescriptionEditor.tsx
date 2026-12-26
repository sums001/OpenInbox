import { useEffect, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extension-placeholder';
import { Bold, Italic, Link as LinkIcon, List, ListOrdered, RemoveFormatting, Underline, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { sanitizeHref } from '../../../shared/html-sanitize';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/form';
import { Tooltip } from '../../components/ui/tooltip';

// Classic Google Calendar-style rich-text description editor matching OpenInbox's Mail Composer toolbar.
export function DescriptionEditor({
  value,
  onChange,
  placeholder = 'Add description',
  compact = false,
}: {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  compact?: boolean;
}) {
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: false,
        blockquote: false,
        code: false,
        codeBlock: false,
        strike: false,
        horizontalRule: false,
        link: {
          openOnClick: false,
          autolink: true,
          HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer' },
        },
      }),
      Placeholder.configure({ placeholder }),
    ],
    content: value || '',
    onUpdate: ({ editor: e }) => {
      onChange(e.isEmpty ? '' : e.getHTML());
    },
  });

  // Sync external reset/switch when editing a different event.
  useEffect(() => {
    if (!editor) return;
    const current = editor.isEmpty ? '' : editor.getHTML();
    if (value !== current && (value === '' || !editor.isFocused)) {
      editor.commands.setContent(value || '', { emitUpdate: false });
    }
  }, [value, editor]);

  const applyLink = () => {
    if (!editor) return;
    const raw = linkUrl.trim();
    if (!raw) {
      editor.chain().focus().unsetLink().run();
      setLinkOpen(false);
      return;
    }
    const candidate = /^https?:\/\/|^mailto:/i.test(raw) ? raw : `https://${raw}`;
    const safe = sanitizeHref(candidate);
    if (!safe) return;
    editor.chain().focus().extendMarkRange('link').setLink({ href: safe }).run();
    setLinkUrl('');
    setLinkOpen(false);
  };

  if (!editor) return null;

  const tool = (label: string, Icon: typeof Bold, active: boolean, run: () => void) => (
    <Tooltip key={label} content={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        onMouseDown={(e) => {
          e.preventDefault();
          run();
        }}
        className={cn(
          'grid h-6 w-6 place-items-center rounded transition-colors',
          active ? 'bg-surface-3 text-fg' : 'text-muted hover:bg-surface-2 hover:text-fg',
        )}
      >
        <Icon className="h-3.5 w-3.5" />
      </button>
    </Tooltip>
  );

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-surface transition-colors focus-within:border-primary focus-within:ring-3 focus-within:ring-[var(--ring)]">
      <div className="flex h-8 items-center gap-0.5 border-b border-border bg-surface-2/50 px-1.5">
        {tool('Bold', Bold, editor.isActive('bold'), () => editor.chain().focus().toggleBold().run())}
        {tool('Italic', Italic, editor.isActive('italic'), () => editor.chain().focus().toggleItalic().run())}
        {tool('Underline', Underline, editor.isActive('underline'), () => editor.chain().focus().toggleUnderline().run())}
        <span className="mx-1 h-4 w-px bg-border" />
        {tool('Bulleted list', List, editor.isActive('bulletList'), () => editor.chain().focus().toggleBulletList().run())}
        {tool('Numbered list', ListOrdered, editor.isActive('orderedList'), () => editor.chain().focus().toggleOrderedList().run())}
        <span className="mx-1 h-4 w-px bg-border" />
        {tool('Insert link', LinkIcon, editor.isActive('link') || linkOpen, () => {
          if (linkOpen) {
            setLinkOpen(false);
          } else {
            setLinkUrl(String(editor.getAttributes('link').href ?? ''));
            setLinkOpen(true);
          }
        })}
        {tool('Clear formatting', RemoveFormatting, false, () => editor.chain().focus().unsetAllMarks().clearNodes().run())}
      </div>

      {linkOpen && (
        <div className="flex items-center gap-1.5 border-b border-border bg-surface-2/70 px-2 py-1.5">
          <Input
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            placeholder="https://example.com"
            aria-label="Link URL"
            className="h-7 flex-1 text-xs"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                applyLink();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setLinkOpen(false);
              }
            }}
          />
          <Button size="xs" variant="primary" className="h-7 px-2 text-xs" onClick={applyLink}>
            Apply
          </Button>
          <button
            type="button"
            aria-label="Cancel link"
            onClick={() => setLinkOpen(false)}
            className="grid h-7 w-7 place-items-center rounded text-faint hover:bg-surface-3 hover:text-fg"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className={cn('calendar-desc-editor scroll-thin overflow-y-auto', compact ? 'max-h-36 min-h-[72px]' : 'max-h-48 min-h-[96px]')}>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
