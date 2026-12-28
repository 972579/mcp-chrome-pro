/** Third-party licence texts for everything that is bundled into a build. */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Find the package a bundled file belongs to.
 * @param {string} file Absolute path below some node_modules folder.
 * @returns {string | undefined} Package folder.
 */
function packageFolder(file) {
  const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file.split(path.sep).join('/'));
  return match?.[1];
}

/**
 * Write a notices file for the packages a bundle contains.
 * @param {object} options
 * @param {Iterable<string>} options.files Absolute paths of all bundled files.
 * @param {string[]} [options.packages] Further package folders to include.
 * @param {{name: string, folder: string}[]} [options.vendored] Vendored sources with LICENSE files.
 * @param {string} options.output File to write.
 */
export function writeNotices({ files, packages = [], vendored = [], output }) {
  const folders = new Set(packages.map((folder) => fs.realpathSync(folder)));
  for (const file of files) {
    const folder = packageFolder(file);
    if (folder) folders.add(fs.realpathSync(folder));
  }
  const sections = [...folders].map((folder) => {
    const { name, version, license } = JSON.parse(
      fs.readFileSync(path.join(folder, 'package.json'), 'utf8'),
    );
    return { title: `${name} ${version} (${license ?? 'see text'})`, text: licenceText(folder) };
  });
  for (const { name, folder } of vendored)
    sections.push({ title: name, text: licenceText(folder) });
  sections.sort((a, b) => a.title.localeCompare(b.title));
  const missing = sections.filter((section) => !section.text);
  if (missing.length)
    throw new Error(`No licence text found for: ${missing.map((s) => s.title).join(', ')}`);
  const body = sections
    .map(({ title, text }) => `## ${title}\n\n\`\`\`text\n${text.trim()}\n\`\`\`\n`)
    .join('\n');
  fs.writeFileSync(
    output,
    `# Third-party notices\n\nThis build includes the following software.\n\n${body}`,
  );
}

/**
 * Read the licence files of a folder, NOTICE included.
 * @param {string} folder Package folder.
 * @returns {string} Their text; empty when there are none.
 */
function licenceText(folder) {
  const names = fs
    .readdirSync(folder)
    .filter((name) => /^(licen[cs]e|copying|notice)(\.|$|-)/i.test(name));
  if (names.length)
    return names.map((name) => fs.readFileSync(path.join(folder, name), 'utf8')).join('\n\n');
  // Some packages only state the licence in their readme.
  const readme = fs.readdirSync(folder).find((name) => /^readme/i.test(name));
  const section =
    readme &&
    /#+\s*licen[cs]e[^\n]*\n([\s\S]*)$/i.exec(
      fs.readFileSync(path.join(folder, readme), 'utf8'),
    )?.[1];
  return section?.trim() ?? '';
}
