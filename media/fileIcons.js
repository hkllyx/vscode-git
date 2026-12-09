(() => {
  'use strict';

  const lookup = (map, key) => key && map && Object.hasOwn(map, key) ? map[key] : undefined;

  function compilePatterns(entries) {
    return entries.flatMap(([pattern, language]) => {
      if (!pattern || typeof language !== 'string') return [];
      const tokens = /\*\*\/|\*\*|\*|\?|\[[^\]]*\]|[{},]|[^*?\[{},]+|\[/g;
      let alternatives = 0;
      const source = [...pattern.matchAll(tokens)].map(([token]) => {
        if (token === '**/') return '(?:[^/]*/)*';
        if (token === '**') return '.*';
        if (token === '*') return '[^/]*';
        if (token === '?') return '[^/]';
        if (token.startsWith('[') && token.endsWith(']')) {
          return `(?!/)${token.replace(/^\[!/, '[^')}`;
        }
        if (token === '{') { alternatives++; return '(?:'; }
        if (token === '}' && alternatives) { alternatives--; return ')'; }
        if (token === ',' && alternatives) return '|';
        return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      try {
        return [{ language, path: pattern.includes('/'), length: pattern.length, test: new RegExp(`^${source}$`, 'i') }];
      } catch { return []; }
    }).reverse().sort((a, b) => b.length - a.length);
  }

  function patternLanguage(patterns, path, name) {
    return patterns.find(pattern => pattern.test.test(pattern.path ? path : name))?.language;
  }

  function matchIcon(theme, variant, path, kind, configurations, contributed, light) {
    const [name, parent] = path.toLowerCase().split('/').reverse();
    const qualified = parent && `${parent}/`;
    const pick = (group, value) => lookup(variant[group], value) ?? lookup(theme.base[group], value);
    const named = (group, value) => pick(group, qualified && qualified + value) ?? pick(group, value);
    const fallback = key => variant[key] ?? theme.base[key];
    if (kind === 'folder') return named('folderNames', name) ?? fallback('folder');
    if (kind === 'folderExpanded') return named('folderNamesExpanded', name) ?? fallback('folderExpanded')
      ?? named('folderNames', name) ?? fallback('folder');
    const suffixes = [];
    if (name.length <= 255) {
      for (let dot = name.indexOf('.'); dot !== -1; dot = name.indexOf('.', dot + 1)) suffixes.push(name.slice(dot + 1));
    }
    const direct = named('fileNames', name) ?? suffixes.map(suffix => named('fileExtensions', suffix)).find(Boolean);
    if (direct) return direct;
    const language = patternLanguage(configurations, path, name) ?? lookup(theme.languages.names, name)
      ?? patternLanguage(contributed, path, name)
      ?? suffixes.map(suffix => lookup(theme.languages.suffixes, `.${suffix}`)).find(Boolean);
    const explicit = pick('languageIds', language);
    if (explicit) return explicit;
    if (!theme.coveredLanguages.includes(language)) {
      const image = lookup(theme.languages.icons, language)?.[light ? 'light' : 'dark'];
      if (image) return { image };
    }
    return fallback('file');
  }

  globalThis.gitBranchCreateFileIcons = ({ el, codicon, onChange }) => {
    let theme;
    let faces = [];
    let palette, rootPath;
    let configurations = [], contributed = [];
    const setOptions = options => {
      rootPath = options.rootPath;
      configurations = compilePatterns(Object.entries(options.associations ?? {}));
    };
    const color = () => {
      const { classList } = document.body;
      if (classList.contains('vscode-high-contrast-light')) return 'highContrastLight';
      if (classList.contains('vscode-high-contrast')) return 'highContrast';
      return classList.contains('vscode-light') ? 'light' : 'base';
    };
    const update = next => {
      for (const face of faces) if (face) document.fonts.delete(face);
      theme = next;
      contributed = compilePatterns(next?.languages?.patterns ?? []);
      faces = (next?.fonts ?? []).map(({ sources }, i) => {
        try {
          const face = new FontFace(`VS Code Git File Theme ${i}`, sources.map(url => `url(${JSON.stringify(url)})`).join(', '));
          document.fonts.add(face);
          return face;
        } catch { return null; }
      });
      palette = color();
      onChange();
    };
    new MutationObserver(() => {
      const next = color();
      if (palette !== next) {
        palette = next;
        if (theme?.icons) onChange();
      }
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

    const render = (id, kind) => {
      const definition = typeof id === 'string' ? lookup(theme?.icons, id) : id;
      if (definition?.image) {
        if (definition.mask) {
          const span = el('span', 'themed-file-icon file-icon-mask');
          span.style.maskImage = `url(${JSON.stringify(definition.image)})`;
          return span;
        }
        const img = el('img', 'themed-file-icon');
        img.alt = '';
        img.src = definition.image;
        return img;
      }
      const face = faces[definition?.font];
      if (face) {
        const glyph = definition.glyph.replace(/\\([\da-f]{1,6})\s?/gi, (match, hex) => {
          const code = parseInt(hex, 16);
          return code <= 0x10ffff ? String.fromCodePoint(code) : match;
        });
        const span = el('span', 'themed-file-icon', glyph);
        span.style.fontFamily = `"${face.family}"`;
        const { color, size } = definition;
        if (/^#[\da-f]{3,8}$/i.test(color)) span.style.color = color;
        if (/^\d+(\.\d+)?(px|em|%)$/.test(size)) span.style.fontSize = size;
        else span.style.fontSize = '150%';
        return span;
      }
      return theme ? null : codicon(kind, 'file-icon');
    };
    const icon = (path, isFolder) => {
      if (theme?.disabled) return null;
      const kind = isFolder ? 'folder' : 'file';
      const variant = theme?.[palette === 'highContrastLight' ? 'highContrast' : palette];
      const light = palette === 'light' || palette === 'highContrastLight';
      const absolute = rootPath ? `${rootPath.replace(/\/$/, '')}/${path}` : path;
      const match = key => variant && matchIcon(theme, variant, absolute, key, configurations, contributed, light);
      const id = match(kind);
      const expanded = isFolder && match('folderExpanded');
      const closed = render(id, kind);
      const opened = expanded && expanded !== id ? render(expanded, kind) : null;
      if (!closed && !opened) return null;
      const wrapper = el('span', 'file-icon-slot');
      wrapper.setAttribute('aria-hidden', 'true');
      if (closed) wrapper.append(closed);
      if (opened) {
        closed?.classList.add('file-icon-collapsed');
        opened.classList.add('file-icon-expanded');
        wrapper.append(opened);
      }
      return wrapper;
    };
    return { update, icon, setOptions,
      get alignFileIconsWithArrows() { return theme?.hasFileIcons && !theme.hasFolderIcons; },
      get hidesArrows() { return theme?.hidesExplorerArrows === true; } };
  };
})();
