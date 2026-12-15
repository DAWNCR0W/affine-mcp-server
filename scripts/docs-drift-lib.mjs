import path from "node:path";
import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt({ html: true });

function relativePath(href) {
  const [file] = href.split(/[?#]/, 1);
  if (!file || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(file)) return;
  const target = path.posix.normalize(decodeURIComponent(file));
  if (target === ".." || target.startsWith("../") || target.startsWith("/")) {
    throw new Error(`README.md links outside the package: ${href}`);
  }
  return target;
}

// Only the English headings used by our guides are needed here. GitHub
// suffixes repeated headings, e.g. the second "HTTP mode" is #http-mode-1.
function headingIds(source) {
  const ids = new Set();
  const tokens = markdown.parse(source, {});
  for (const [index, token] of tokens.entries()) {
    if (token.type !== "heading_open") continue;
    const heading = tokens[index + 1].children.map(child => child.content).join("");
    const base = heading.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-");
    let id = base;
    for (let number = 1; ids.has(id); number++) id = base + "-" + number;
    ids.add(id);
  }
  return ids;
}

export function validateReadme(source, readGuide) {
  const errors = [];
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    // Catch pasted examples as well as prose. Allow typographic punctuation.
    if (/(?![A-Za-z])[\p{L}\p{M}]/u.test(line)) {
      errors.push(`README.md:${index + 1}: Use English text and examples. Keep multilingual fixtures in tests.`);
    }
  }
  const headings = new Map();
  for (const token of markdown.parse(source, {})) {
    if (token.type === "fence" && token.info.trim() === "json") {
      try {
        JSON.parse(token.content);
      } catch {
        errors.push(`README.md:${token.map[0] + 1}: Invalid JSON example.`);
      }
    }
    for (const child of token.children ?? []) {
      if (child.type !== "link_open") continue;
      const href = child.attrGet("href");
      const target = /^([^:#?]*\.md)?(?:\?[^#]*)?#(.+)$/i.exec(href);
      if (!target) continue;
      const [, rawFile, fragment] = target;
      const file = rawFile ? relativePath(rawFile) : "README.md";
      if (!file) continue;
      if (!headings.has(file)) {
        const content = file === "README.md" ? source : readGuide(file);
        if (content === undefined) continue; // The package path check reports missing files.
        headings.set(file, headingIds(content));
      }
      if (!headings.get(file).has(fragment)) errors.push(`README.md links to a missing heading: ${href}.`);
    }
  }
  return errors;
}

function sortedUnique(values) {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function duplicateValues(values) {
  return sortedUnique(values.filter((value, index) => values.indexOf(value) !== index));
}

export function extractCodeValuesFromTables(markdown, firstColumnHeader) {
  const lines = markdown.split(/\r?\n/);
  const values = [];
  const escapedHeader = firstColumnHeader.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerPattern = new RegExp(`^\\|\\s*${escapedHeader}\\s*\\|`, "i");

  for (let index = 0; index < lines.length; index += 1) {
    if (!headerPattern.test(lines[index].trim())) continue;

    index += 2;
    while (index < lines.length && /^\s*\|/.test(lines[index])) {
      const match = lines[index].match(/^\s*\|\s*`([^`]+)`\s*\|/);
      if (match) values.push(match[1]);
      index += 1;
    }
    index -= 1;
  }

  return values;
}

export function extractDocumentedTools(markdown) {
  return extractCodeValuesFromTables(markdown, "Tool");
}

export function extractDocumentedRuntimeVariables(markdown) {
  return extractCodeValuesFromTables(markdown, "Variable")
    .filter(value => /^[A-Z][A-Z0-9_]+$/.test(value));
}

export function extractRuntimeConfigVariables(sourceTexts) {
  const variables = [];
  const accessPatterns = [
    /\breadList\(\s*env,\s*["']([A-Z][A-Z0-9_]+)["']/g,
    /\bprocess\.env\.([A-Z][A-Z0-9_]+)/g,
    /\bprocess\.env\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]/g,
    /\benv\.([A-Z][A-Z0-9_]+)/g,
    /\benv\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]/g,
    /\benv\(\s*["']([A-Z][A-Z0-9_]+)["']/g,
  ];
  for (const source of sourceTexts) {
    for (const pattern of accessPatterns) {
      for (const match of source.matchAll(pattern)) {
        variables.push(match[1]);
      }
    }
  }
  return sortedUnique(variables);
}

export function extractRelativeMarkdownTargets(source) {
  const targets = [];
  const links = [];
  // README uses a <picture> for its light and dark canvas examples.
  const imagePattern = /<(?:img|source)\b[^>]*?\s(src|srcset)=["']([^"']+)["']/gi;
  function collectImages(html) {
    for (const [, attribute, value] of html.matchAll(imagePattern)) {
      if (value.startsWith("data:")) continue;
      if (attribute.toLowerCase() === "srcset") {
        links.push(...value.split(",").map(item => item.trim().split(/\s+/, 1)[0]));
      } else {
        links.push(value);
      }
    }
  }
  // Resolve inline and reference-style links with the same parser as the
  // heading check. A Markdown example in a code fence is not a link.
  for (const token of markdown.parse(source, {})) {
    if (token.type === "html_block") collectImages(token.content);
    for (const child of token.children ?? []) {
      if (child.type === "link_open") links.push(child.attrGet("href"));
      if (child.type === "image") links.push(child.attrGet("src"));
      if (child.type === "html_inline") collectImages(child.content);
    }
  }
  for (const link of links) {
    const target = relativePath(link);
    if (target) targets.push(target);
  }
  return sortedUnique(targets);
}

export function isPackagePathIncluded(target, packageFiles) {
  const normalizedTarget = path.posix.normalize(target.replace(/^\.\//, ""));
  const basename = path.posix.basename(normalizedTarget).toLowerCase();
  if (
    basename === "package.json" ||
    /^readme(?:\.|$)/.test(basename) ||
    /^licen[cs]e(?:\.|$)/.test(basename)
  ) {
    return true;
  }
  if (!Array.isArray(packageFiles)) return true;

  return packageFiles.some(entry => {
    if (typeof entry !== "string") return false;
    const normalizedEntry = path.posix.normalize(entry.replace(/^\.\//, "")).replace(/\/$/, "");
    return normalizedTarget === normalizedEntry || normalizedTarget.startsWith(`${normalizedEntry}/`);
  });
}

export function validateDocumentation({
  manifestTools,
  documentedTools,
  runtimeConfigVariables,
  documentedRuntimeVariables,
  readmeTargets,
  packageFiles,
  existingPaths,
}) {
  const errors = [];
  const manifestSet = new Set(manifestTools);
  const documentedToolSet = new Set(documentedTools);
  const runtimeVariableSet = new Set(runtimeConfigVariables);
  const documentedVariableSet = new Set(documentedRuntimeVariables);

  const missingTools = sortedUnique(manifestTools.filter(tool => !documentedToolSet.has(tool)));
  if (missingTools.length > 0) {
    errors.push(`Manifest tools missing from docs/tool-reference.md: ${missingTools.join(", ")}.`);
  }

  const unknownTools = sortedUnique(documentedTools.filter(tool => !manifestSet.has(tool)));
  if (unknownTools.length > 0) {
    errors.push(`Documented canonical tools missing from tool-manifest.json: ${unknownTools.join(", ")}.`);
  }

  const duplicateTools = duplicateValues(documentedTools);
  if (duplicateTools.length > 0) {
    errors.push(`Duplicate canonical tool rows in docs/tool-reference.md: ${duplicateTools.join(", ")}.`);
  }

  const missingVariables = sortedUnique(
    runtimeConfigVariables.filter(variable => !documentedVariableSet.has(variable))
  );
  if (missingVariables.length > 0) {
    errors.push(
      `Runtime configuration variables missing from configuration tables: ${missingVariables.join(", ")}.`
    );
  }

  const unknownVariables = sortedUnique(
    documentedRuntimeVariables.filter(variable => !runtimeVariableSet.has(variable))
  );
  if (unknownVariables.length > 0) {
    errors.push(
      `Documented configuration variables missing from runtime source: ${unknownVariables.join(", ")}.`
    );
  }

  const duplicateVariables = duplicateValues(documentedRuntimeVariables);
  if (duplicateVariables.length > 0) {
    errors.push(`Duplicate configuration variable rows in configuration docs: ${duplicateVariables.join(", ")}.`);
  }

  for (const target of readmeTargets) {
    if (!existingPaths.has(target)) {
      errors.push(`README.md links to a missing local path: ${target}.`);
      continue;
    }
    if (!isPackagePathIncluded(target, packageFiles)) {
      errors.push(`README.md local link is excluded from the npm package: ${target}.`);
    }
  }

  return errors;
}
