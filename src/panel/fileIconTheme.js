'use strict';

const { readFileSync, realpathSync } = require('node:fs');
const path = require('node:path');

const IMAGE = /\.(svg|png|gif|webp|jpe?g|ico)$/i;
const FONT = /\.(woff2?|ttf|otf)$/i;
const DEFAULTS = ['file', 'folder', 'folderExpanded'];
const ASSOCIATIONS = ['fileNames', 'fileExtensions', 'languageIds', 'folderNames', 'folderNamesExpanded'];

function readThemeJson(file) {
  // Keep quoted strings intact while removing comments and trailing commas.
  const strings = /"(?:[^"\\]|\\.)*"/;
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(
    new RegExp(`${strings.source}|//[^\\r\\n]*|/\\*[\\s\\S]*?\\*/`, 'g'), token => token.startsWith('"') ? token : ' ');
  return JSON.parse(text.replace(new RegExp(`${strings.source}|,(?=\\s*[}\\]])`, 'g'), token => token === ',' ? '' : token));
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function languageAssociations(extensions, attachIcon) {
  const names = new Map(), suffixes = new Map();
  const patterns = [], icons = new Map();
  for (const extension of extensions) {
    const languages = extension.packageJSON.contributes?.languages;
    if (!Array.isArray(languages)) continue;
    for (const { id, filenames = [], extensions: endings = [], filenamePatterns = [], icon } of languages) {
      if (typeof id !== 'string') continue;
      for (const name of filenames) if (typeof name === 'string') names.set(name.toLowerCase(), id);
      for (const ending of endings) if (typeof ending === 'string') suffixes.set(ending.toLowerCase(), id);
      for (const pattern of filenamePatterns) if (typeof pattern === 'string') patterns.push([pattern, id]);
      if (icon) {
        const dark = attachIcon(extension, icon.dark);
        const light = attachIcon(extension, icon.light);
        if (dark && light) icons.set(id, { dark, light });
      }
    }
  }
  return { names: Object.fromEntries(names), suffixes: Object.fromEntries(suffixes), patterns, icons: Object.fromEntries(icons) };
}

function readFileIconTheme(id, extensions, assetUri) {
  const roots = new Set();
  if (id === null) return { roots, theme: { disabled: true } };
  const assetAt = (root, directory, relative, type) => {
    if (typeof relative !== 'string' || !type.test(relative)) return undefined;
    try {
      const file = realpathSync(path.resolve(directory, relative));
      if (!within(root, file) || !type.test(file)) return undefined;
      const uri = assetUri(file);
      roots.add(path.dirname(file));
      return uri;
    } catch { return undefined; }
  };
  for (const extension of extensions) {
    if (extension.extensionUri.scheme !== 'file') continue;
    const entry = extension.packageJSON.contributes?.iconThemes?.find(theme => theme.id === id);
    if (!entry) continue;
    try {
      const root = realpathSync(extension.extensionPath);
      const themeFile = realpathSync(path.resolve(root, entry.path));
      if (!within(root, themeFile)) continue;
      const doc = readThemeJson(themeFile);
      if (!doc.iconDefinitions) continue;
      const assets = new Map();
      const asset = (relative, type) => {
        if (typeof relative !== 'string' || !type.test(relative)) return undefined;
        if (!assets.has(relative)) assets.set(relative, assetAt(root, path.dirname(themeFile), relative, type));
        return assets.get(relative);
      };
      const fontNames = new Map();
      const fonts = [];
      for (const font of doc.fonts ?? []) {
        const sources = (font.src ?? []).map(source => asset(source.path, FONT)).filter(Boolean);
        if (!sources.length) continue;
        fontNames.set(font.id, fonts.length);
        fonts.push({ sources, size: font.size });
      }
      const icons = new Map();
      for (const [key, def] of Object.entries(doc.iconDefinitions)) {
        const image = asset(def.iconPath, IMAGE) ?? asset(def.iconMaskPath, IMAGE);
        const font = fontNames.get(def.fontId) ?? 0;
        if (image) icons.set(key, { image, mask: doc.usesCurrentColor === true });
        else if (typeof def.fontCharacter === 'string' && fonts[font]) {
          icons.set(key, { glyph: def.fontCharacter, color: def.fontColor, size: def.fontSize ?? fonts[font].size, font });
        }
      }
      const mappings = variant => {
        const result = {};
        for (const key of DEFAULTS) if (icons.has(variant?.[key])) result[key] = variant[key];
        for (const key of ASSOCIATIONS) {
          const entries = Object.entries(variant?.[key] ?? {}).filter(([, icon]) => icons.has(icon));
          if (entries.length) result[key] = Object.fromEntries(entries.map(([name, icon]) => [name.toLowerCase(), icon]));
        }
        if (result.languageIds?.json && !result.languageIds.jsonc) result.languageIds.jsonc = result.languageIds.json;
        return result;
      };
      const base = mappings(doc), light = mappings(doc.light), highContrast = mappings(doc.highContrast);
      const variants = [base, light, highContrast];
      const specificFiles = variants.some(variant => variant.fileNames || variant.fileExtensions || variant.languageIds);
      const showLanguageIcons = doc.showLanguageModeIcons ?? specificFiles;
      const languages = languageAssociations(extensions, (owner, relative) => {
        if (!showLanguageIcons || owner.extensionUri.scheme !== 'file' || !relative) return undefined;
        try {
          const ownerRoot = realpathSync(owner.extensionPath);
          return assetAt(ownerRoot, ownerRoot, relative, IMAGE);
        } catch { return undefined; }
      });
      return { roots, theme: { icons: Object.fromEntries(icons), fonts, base, light, highContrast, languages,
        coveredLanguages: [...new Set(variants.flatMap(variant => Object.keys(variant.languageIds ?? {})))],
        hasFileIcons: showLanguageIcons || specificFiles || variants.some(variant => variant.file),
        hasFolderIcons: variants.some(variant => DEFAULTS.slice(1).some(key => variant[key]) || variant.folderNames || variant.folderNamesExpanded),
        hidesExplorerArrows: doc.hidesExplorerArrows === true } };
    } catch { /* A missing or invalid theme must not block the Git panel. */ }
  }
  return { roots: new Set(), theme: null };
}

module.exports = { readFileIconTheme };
