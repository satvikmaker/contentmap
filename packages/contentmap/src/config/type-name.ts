/**
 * The type a collection's documents are exported as: `posts` -> `Post`.
 *
 * Only the last word of a compound name is singularised, so `blogPosts`
 * becomes `BlogPost` and `caseStudies` becomes `CaseStudy`.
 */
export function pascalSingular(name: string): string {
  return capitalise(singularizeLastWord(name, singular))
}

/**
 * What versions before 1.3.0 called the type.
 *
 * Those versions stripped "es" from anything ending in "ses", so `releases`
 * was exported as `Releas`, `cases` as `Cas` and `courses` as `Cours`; and
 * every "-ies" became "-y", so `series` was `Sery` and `movies` was `Movy`.
 * The generated declarations keep the old name as a deprecated alias of the
 * new one, so code written against it still compiles.
 */
export function legacyPascalSingular(name: string): string {
  return capitalise(legacySingular(name))
}

/** Irregular plurals, and words whose plural a suffix rule gets wrong. */
const IRREGULAR: Readonly<Record<string, string>> = {
  people: 'person',
  children: 'child',
  men: 'man',
  women: 'woman',
  analyses: 'analysis',
  theses: 'thesis',
  crises: 'crisis',
  indices: 'index',
  matrices: 'matrix',
  vertices: 'vertex',
  quizzes: 'quiz',
  aliases: 'alias',
  atlases: 'atlas',
  biases: 'bias',
  canvases: 'canvas',
  gases: 'gas',
  cookies: 'cookie',
  movies: 'movie',
  calories: 'calorie',
  selfies: 'selfie',
  zombies: 'zombie',
  ties: 'tie',
  pies: 'pie',
  caches: 'cache',
  niches: 'niche',
  headaches: 'headache',
  abuses: 'abuse',
  excuses: 'excuse'
}

/** Words that are the same in both forms, or that are not plural at all. */
const INVARIANT = /^(news|series|species|data|metadata|media|feedback|software|info)$/

function singular(word: string): string {
  const irregular = IRREGULAR[word]
  if (irregular !== undefined) return irregular
  if (INVARIANT.test(word)) return word
  // Already singular: class, status, analysis.
  if (/(ss|us|is)$/.test(word)) return word
  if (/ies$/.test(word)) return word.slice(0, -3) + 'y'
  // boxes, matches, wishes, addresses, quizzes' cousins.
  if (/(ch|sh|x|z|ss)es$/.test(word)) return word.slice(0, -2)
  // statuses, buses, bonuses, viruses — but not causes or houses.
  if (/[^aeiou]uses$/.test(word)) return word.slice(0, -2)
  // releases, cases, courses, responses: the "e" belongs to the word.
  if (/s$/.test(word)) return word.slice(0, -1)
  return word
}

/** The rule set before 1.3.0, kept only to name the deprecated aliases. */
function legacySingular(word: string): string {
  if (/(ss|us|is|s's)$/i.test(word)) return word
  if (/ies$/i.test(word)) return word.slice(0, -3) + 'y'
  if (/(ch|sh|x|z|s)es$/i.test(word)) return word.slice(0, -2)
  if (/s$/i.test(word)) return word.slice(0, -1)
  return word
}

function singularizeLastWord(name: string, rule: (word: string) => string): string {
  // `blogPosts` -> head `blog`, tail `Posts`; an all-caps name is one word.
  const tail = /[A-Z]?[a-z]+$/.exec(name)?.[0] ?? name
  const head = name.slice(0, name.length - tail.length)
  const lower = tail.toLowerCase()
  const result = rule(lower)
  if (tail === tail.toUpperCase()) return head + result.toUpperCase()
  if (tail[0] !== lower[0]) return head + capitalise(result)
  return head + result
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}
