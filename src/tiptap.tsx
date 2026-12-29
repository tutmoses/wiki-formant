'use client';

// tiptap.tsx — the custom editor nodes the wikis share.
//
// Behind its own subpath so a module that only wants the taxonomy or the MCP
// transport never loads the `@tiptap/*` packages.
//
// What is shared is the node schema and its behaviour, never appearance. Class
// names and icons are injected, which is what lets one wiki keep `text-jupiter`
// and the other `text-accent` without either forking the node. It also keeps
// this file from dragging an icon library in behind it.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Extension, Node as TiptapNode, mergeAttributes, type Editor } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import TiptapYoutube from '@tiptap/extension-youtube';
import TiptapCodeBlock from '@tiptap/extension-code-block';
import { onTweetResize, tweetEmbedSrc } from './dom.js';
import { DEFAULT_IFRAME_HOSTS } from './headers.js';
import { caretAfterEmbed, isShortMapUrl, MAP_RESOLVING, resolveMapUrl as resolveMapRoute, settleMapEmbed, toMapEmbedUrl } from './maps.js';
import { useClickOutside } from './react.js';
import { cx } from './html.js';
import { slugifyHeading, uniqueHeadingId } from './headings.js';
import { CODE_LANGS, DEFAULT_LANG } from './blocks.js';

// ---- iframe -----------------------------------------------------------------

/**
 * An embed's address, if it is https on one of `hosts`, the ones the
 * sanitiser and the CSP admit; otherwise null, and the node draws an empty
 * frame. The editor draws stored HTML on the origin where its author is
 * signed in, and a `javascript:` src runs there under any CSP with
 * 'unsafe-inline' script.
 */
function embedSrc(src: unknown, hosts: readonly string[] = DEFAULT_IFRAME_HOSTS): string | null {
  if (typeof src !== 'string') return null;
  try {
    const u = new URL(src);
    return u.protocol === 'https:' && hosts.includes(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

/** Any other frame, on the hosts the app's sanitiser keeps: one it drew empty, a save would strip. */
const createIframe = (hosts: readonly string[]) =>
  TiptapNode.create({
    name: 'iframe',
    group: 'block',
    atom: true,
    addAttributes() {
      return { src: { default: null }, width: { default: '100%' }, height: { default: '400' } };
    },
    parseHTML() {
      return [{ tag: 'iframe' }];
    },
    renderHTML({ HTMLAttributes }) {
      return [
        'div',
        { 'data-iframe-embed': '', class: 'iframe-embed' },
        ['iframe', mergeAttributes({ ...HTMLAttributes, src: embedSrc(HTMLAttributes.src, hosts) }, { frameborder: '0', allowfullscreen: 'true' })],
      ];
    },
  });

// ---- youtube ----------------------------------------------------------------

/**
 * The stock extension plus the paste rule it does not ship with. A stored
 * address is kept as it is: the stock parser rebuilds it, which would move a
 * youtube-nocookie.com player to youtube.com on the page's next save.
 */
const YouTube = TiptapYoutube.extend({
  addAttributes() {
    return { ...this.parent?.(), src: { default: null } };
  },
  addPasteRules() {
    return [
      {
        find: /https?:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]+)[^\s]*/g,
        handler: ({ match, chain, range }) => {
          if (match[0]) chain().deleteRange(range).setYoutubeVideo({ src: match[0] }).command(caretAfterEmbed).run();
        },
      },
    ];
  },
});

// ---- twitter ----------------------------------------------------------------

function TwitterEmbedView({ node }: { node: any }) {
  const containerRef = useRef<HTMLDivElement>(null);
  // The embed posts its measured height back; `onTweetResize` owns the origin
  // check, and the source keeps one tweet's height off every other.
  useEffect(
    () =>
      onTweetResize((height, source) => {
        const iframe = containerRef.current?.querySelector('iframe');
        if (iframe && iframe.contentWindow === source) iframe.style.height = `${height}px`;
      }),
    [],
  );
  return (
    <NodeViewWrapper>
      <div ref={containerRef} className="twitter-embed">
        <iframe src={tweetEmbedSrc(node.attrs.tweetId)} scrolling="no" allowFullScreen />
      </div>
    </NodeViewWrapper>
  );
}

const TwitterEmbed = TiptapNode.create({
  name: 'twitterEmbed',
  group: 'block',
  atom: true,
  addAttributes() {
    return { tweetId: { default: null }, url: { default: null } };
  },
  parseHTML() {
    return [
      {
        tag: 'div[data-twitter-embed]',
        getAttrs: el => ({
          tweetId: (el as HTMLElement).dataset.tweetId,
          url: (el as HTMLElement).dataset.url,
        }),
      },
    ];
  },
  renderHTML({ node }) {
    return [
      'div',
      {
        'data-twitter-embed': '',
        'data-tweet-id': node.attrs.tweetId,
        'data-url': node.attrs.url,
        class: 'twitter-embed',
      },
      [
        'iframe',
        {
          src: tweetEmbedSrc(node.attrs.tweetId),
          frameborder: '0',
          allowfullscreen: 'true',
          scrolling: 'no',
        },
      ],
    ];
  },
  addNodeView() {
    return ReactNodeViewRenderer(TwitterEmbedView);
  },
  addPasteRules() {
    return [
      {
        find: /https?:\/\/(?:twitter\.com|x\.com)\/\w+\/status\/(\d+)/g,
        handler: ({ match, chain, range }) => {
          const tweetId = match[1];
          if (tweetId)
            chain()
              .deleteRange(range)
              .insertContent({ type: 'twitterEmbed', attrs: { tweetId, url: match[0] } })
              .command(caretAfterEmbed)
              .run();
        },
      },
    ];
  },
});

// ---- map --------------------------------------------------------------------

export interface MapEmbedOptions {
  /**
   * Follow a shortened map URL to one that can be embedded, or null.
   *
   * Injected because it needs the consumer's own API route: a `maps.app.goo.gl`
   * link cannot be resolved in the browser, so each app proxies the redirect.
   * The synchronous half of the parsing is `wiki-formant/maps`, used directly.
   */
  resolveMapUrl: (url: string) => Promise<string | null>;
}

/**
 * Google and Apple map links, pasted.
 *
 * A shortened link inserts immediately as a placeholder and settles once the
 * redirect resolves (`settleMapEmbed`): the embed, or the link as text when it
 * cannot be resolved, never a blank frame.
 */
function createMapEmbed({ resolveMapUrl }: MapEmbedOptions) {
  return TiptapNode.create({
    name: 'mapEmbed',
    group: 'block',
    atom: true,
    addAttributes() {
      return { src: { default: null }, url: { default: null } };
    },
    parseHTML() {
      return [
        {
          tag: 'div[data-map-embed]',
          getAttrs: el => ({
            src: (el as HTMLElement).querySelector('iframe')?.getAttribute('src'),
            url: (el as HTMLElement).dataset.url,
          }),
        },
      ];
    },
    renderHTML({ node }) {
      return [
        'div',
        { 'data-map-embed': '', 'data-url': node.attrs.url || '', class: 'map-embed' },
        [
          'iframe',
          {
            src: embedSrc(node.attrs.src),
            frameborder: '0',
            allowfullscreen: 'true',
            loading: 'lazy',
            referrerpolicy: 'no-referrer-when-downgrade',
          },
        ],
      ];
    },
    addPasteRules() {
      const ext = this;
      const handler = ({ match, chain, range }: any) => {
        const url = match[0];
        const src = toMapEmbedUrl(url);
        if (src) {
          chain().deleteRange(range).insertContent({ type: 'mapEmbed', attrs: { src, url } }).command(caretAfterEmbed).run();
          return;
        }
        if (isShortMapUrl(url)) {
          chain()
            .deleteRange(range)
            .insertContent({ type: 'mapEmbed', attrs: { src: MAP_RESOLVING, url } })
            .command(caretAfterEmbed)
            .run();
          settleMapEmbed(ext.editor, url, resolveMapUrl);
        }
      };
      return [
        { find: /https?:\/\/(?:www\.)?google\.[a-z.]+\/maps[^\s]*/g, handler },
        { find: /https?:\/\/maps\.app\.goo\.gl\/[^\s]+/g, handler },
        { find: /https?:\/\/goo\.gl\/maps\/[^\s]+/g, handler },
        { find: /https?:\/\/maps\.apple\.com[^\s]*/g, handler },
        { find: /https?:\/\/embed\.apple\.com\/maps[^\s]*/g, handler },
      ];
    },
  });
}

// ---- every embed ------------------------------------------------------------

/**
 * Every player a pasted link becomes – a YouTube video, a post on X, a Google
 * or Apple map – and any other allowed iframe, as one list, so no pasted post
 * is left a bare link. `resolveMapUrl` follows a shortened map link,
 * through `/api/resolve-map` unless an app routes it another way.
 * `iframeHosts` is the list the app's sanitiser and `frame-src` take, where
 * it has one of its own: the editor then draws, and saves, every frame the
 * page shows.
 */
export const embedNodes = ({ resolveMapUrl = resolveMapRoute, iframeHosts = DEFAULT_IFRAME_HOSTS }: Partial<MapEmbedOptions> & { iframeHosts?: readonly string[] } = {}) => [
  YouTube,
  createIframe(iframeHosts),
  TwitterEmbed,
  createMapEmbed({ resolveMapUrl }),
];

// ---- code block -------------------------------------------------------------

export interface CodeBlockClassNames {
  wrapper?: string;
  /** The control cluster, positioned over the block. */
  control?: string;
  button?: string;
  dropdown?: string;
  option?: string;
  /** Applied alongside `option` on the selected language. */
  optionActive?: string;
}

export interface CodeBlockOptions {
  /** Selectable languages. Default `CODE_LANGS`. */
  langs?: readonly string[];
  /** Default `DEFAULT_LANG`. */
  defaultLang?: string;
  classNames?: CodeBlockClassNames;
  icons?: {
    lang?: ReactNode;
    /** Receives whether the dropdown is open, as `TableOfContents`'s icon does. */
    chevron?: (open: boolean) => ReactNode;
    selected?: ReactNode;
  };
}

/** The classes `base.css` draws a code block's language picker with, each replaceable. */
const CODE_BLOCK_CLASSES: Required<CodeBlockClassNames> = {
  wrapper: 'code-block',
  control: 'code-block-control',
  button: 'code-block-button',
  dropdown: 'code-block-menu',
  option: 'code-block-option',
  optionActive: 'active',
};

/** A code block whose language is pickable from a dropdown. */
export function createCodeBlock({
  langs = CODE_LANGS,
  defaultLang = DEFAULT_LANG,
  classNames: own = {},
  icons = {},
}: CodeBlockOptions = {}) {
  const classNames = { ...CODE_BLOCK_CLASSES, ...own };
  function CodeBlockView({
    node,
    updateAttributes,
  }: {
    node: any;
    updateAttributes: (attrs: Record<string, any>) => void;
  }) {
    const [open, setOpen] = useState(false);
    const close = useCallback(() => setOpen(false), []);
    const dropdownRef = useClickOutside<HTMLDivElement>(close);
    const lang = node.attrs.language || defaultLang;

    return (
      <NodeViewWrapper className={classNames.wrapper}>
        <div ref={dropdownRef} className={classNames.control}>
          <button type="button" onClick={() => setOpen(!open)} className={classNames.button} aria-label={`Language: ${lang}`} aria-expanded={open}>
            {icons.lang}
            <span>{lang}</span>
            {icons.chevron?.(open)}
          </button>
          {open && (
            <div className={classNames.dropdown}>
              {langs.map(l => (
                <button
                  type="button"
                  key={l}
                  onClick={() => {
                    updateAttributes({ language: l });
                    setOpen(false);
                  }}
                  className={cx(classNames.option, l === lang && classNames.optionActive)}
                >
                  {l}
                  {l === lang && icons.selected}
                </button>
              ))}
            </div>
          )}
        </div>
        <pre>
          <NodeViewContent<'code'> as="code" className={`language-${lang}`} />
        </pre>
      </NodeViewWrapper>
    );
  }

  return TiptapCodeBlock.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        language: {
          default: defaultLang,
          parseHTML: el => el.querySelector('code')?.className?.match(/language-(\w+)/)?.[1] || defaultLang,
        },
      };
    },
    addNodeView() {
      return ReactNodeViewRenderer(CodeBlockView);
    },
  });
}

// ---- tabs -------------------------------------------------------------------

export interface TabsClassNames {
  editor?: string;
  list?: string;
  tab?: string;
  /** Applied alongside `tab` on the open tab. */
  tabActive?: string;
  title?: string;
  remove?: string;
  add?: string;
  content?: string;
}

export interface TabsOptions {
  classNames?: TabsClassNames;
  icons?: { add?: ReactNode; remove?: ReactNode };
}

/** The classes `base.css` draws the tab editor with, each replaceable. */
const TABS_CLASSES: Required<TabsClassNames> = {
  editor: 'tabs-editor',
  list: 'tabs-list',
  tab: 'tab-button',
  tabActive: 'active',
  title: 'tab-title',
  remove: 'tab-remove',
  add: 'tab-add',
  content: 'tabs-content',
};

/**
 * A tab group and its items, which must be registered together — `tabGroup`'s
 * content expression is `tabItem+`, so registering one without the other leaves
 * a node type the schema cannot satisfy.
 */
export function createTabs({
  classNames: own = {},
  icons: ownIcons = {},
}: TabsOptions = {}) {
  const classNames = { ...TABS_CLASSES, ...own };
  const icons = { add: '+', remove: '×', ...ownIcons };
  function TabGroupView({
    node,
    getPos,
    editor,
    updateAttributes,
  }: {
    node: any;
    getPos: () => number | undefined;
    editor: Editor;
    updateAttributes: (attrs: Record<string, any>) => void;
  }) {
    const activeTab = node.attrs.activeTab ?? 0;
    const tabs = node.content.content || [];
    const setActiveTab = (i: number) => updateAttributes({ activeTab: i });

    // Positions are walked from the group's own start rather than cached: every
    // edit inside a tab shifts every position after it.
    // Undefined once the group has left the document.
    const posOf = (index: number) => {
      const start = getPos();
      if (start === undefined) return undefined;
      let pos = start + 1;
      for (let i = 0; i < index; i++) pos += tabs[i].nodeSize;
      return pos;
    };

    const addTab = () => {
      const end = posOf(tabs.length);
      if (end === undefined) return;
      editor
        .chain()
        .focus()
        .insertContentAt(end, {
          type: 'tabItem',
          attrs: { title: `Tab ${tabs.length + 1}` },
          content: [{ type: 'paragraph' }],
        })
        .run();
    };

    const removeTab = (index: number) => {
      // `tabItem+` means the last tab cannot be removed.
      if (tabs.length <= 1) return;
      const pos = posOf(index);
      if (pos === undefined) return;
      editor.chain().focus().deleteRange({ from: pos, to: pos + tabs[index].nodeSize }).run();
      // The open tab stays open: removing one before it moves it down a place.
      const at = Math.min(activeTab, tabs.length - 1);
      const next = Math.max(0, index < at ? at - 1 : Math.min(at, tabs.length - 2));
      if (next !== activeTab) setActiveTab(next);
    };

    const renameTab = (index: number, title: string) => {
      const pos = posOf(index);
      if (pos === undefined) return;
      const { tr } = editor.state;
      tr.setNodeMarkup(pos, undefined, { title });
      editor.view.dispatch(tr);
    };

    return (
      <NodeViewWrapper data-tabs="" data-active-tab={activeTab}>
        <div className={classNames.editor}>
          <div className={classNames.list}>
            {tabs.map((tab: any, i: number) => (
              <div key={i} className={cx(classNames.tab, activeTab === i && classNames.tabActive)}>
                <input
                  type="text"
                  value={tab.attrs.title}
                  onChange={e => renameTab(i, e.target.value)}
                  onClick={() => setActiveTab(i)}
                  className={classNames.title}
                  aria-label="Tab name"
                />
                {tabs.length > 1 && (
                  <button type="button" onClick={() => removeTab(i)} className={classNames.remove} aria-label="Remove this tab" title="Remove this tab">
                    {icons.remove}
                  </button>
                )}
              </div>
            ))}
            <button type="button" onClick={addTab} className={classNames.add} aria-label="Add a tab" title="Add a tab">
              {icons.add}
            </button>
          </div>
          <div className={classNames.content}>
            <NodeViewContent />
          </div>
        </div>
      </NodeViewWrapper>
    );
  }

  const TabGroup = TiptapNode.create({
    name: 'tabGroup',
    group: 'block',
    content: 'tabItem+',
    addAttributes() {
      return { activeTab: { default: 0 } };
    },
    parseHTML() {
      return [{ tag: 'div[data-tabs]' }];
    },
    renderHTML({ HTMLAttributes, node }) {
      return [
        'div',
        mergeAttributes(HTMLAttributes, {
          'data-tabs': '',
          'data-active-tab': node.attrs.activeTab,
        }),
        0,
      ];
    },
    addNodeView() {
      return ReactNodeViewRenderer(TabGroupView);
    },
  });

  const TabItem = TiptapNode.create({
    name: 'tabItem',
    group: 'tabItem',
    content: 'block+',
    defining: true,
    isolating: true,
    addAttributes() {
      return { title: { default: 'Tab' } };
    },
    parseHTML() {
      return [
        {
          tag: 'div[data-tab-item]',
          getAttrs: el => ({ title: (el as HTMLElement).getAttribute('data-tab-title') || 'Tab' }),
        },
      ];
    },
    renderHTML({ HTMLAttributes, node }) {
      return [
        'div',
        mergeAttributes(HTMLAttributes, {
          'data-tab-item': '',
          'data-tab-title': node.attrs.title,
        }),
        0,
      ];
    },
  });

  return { TabGroup, TabItem };
}

// ---- heading ids while editing ---------------------------------------------------

/**
 * Gives each heading in the editor the id its published copy will carry, so an
 * "on this page" rail can list it while the page is being written.
 *
 * A decoration, not an attribute: the id is in the editor's DOM and never in
 * `getHTML()`, so stored HTML stays id-free and `injectHeadingIds` still mints
 * the published ids. Pass the same `slug` the wiki passes there. The dedupe is
 * `uniqueHeadingId`, the one `injectHeadingIds` uses, so the two cannot drift.
 */
export function createHeadingIds({ slug = slugifyHeading }: { slug?: (text: string) => string } = {}) {
  return Extension.create({
    name: 'headingIds',
    addProseMirrorPlugins: () => [
      new Plugin({
        props: {
          decorations: ({ doc }) => {
            const used = new Set<string>();
            const decorations: Decoration[] = [];
            doc.descendants((node, pos) => {
              if (node.type.name !== 'heading') return;
              const id = uniqueHeadingId(slug(node.textContent), used);
              if (!id) return false;
              used.add(id);
              decorations.push(Decoration.node(pos, pos + node.nodeSize, { id }));
              return false;
            });
            return DecorationSet.create(doc, decorations);
          },
        },
      }),
    ],
  });
}
