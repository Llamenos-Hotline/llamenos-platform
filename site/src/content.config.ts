import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { NAV_SECTIONS } from './utils/docs-nav';

/**
 * The docs sidebar, header section, breadcrumbs, prev/next and overview cards are all derived from
 * this block by `buildDocsTree` (src/utils/docs-nav.ts) — there is no other list of pages. Only the
 * `en` entry carries it: every other locale inherits it by slug, so translators never maintain it.
 * `parent` is the locale-free slug of the parent page (`deploy/self-hosting`, `index` for the root).
 */
const docsNav = z.object({
  section: z.enum(NAV_SECTIONS),
  order: z.number(),
  label: z.string().optional(),
  parent: z.string().optional(),
  hidden: z.boolean().optional(),
});

const docs = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/docs' }),
  schema: z.object({
    title: z.string(),
    description: z.string().optional(),
    nav: docsNav.optional(),
  }),
});

const guides = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/guides' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    audience: z.array(z.enum(['admin', 'user', 'caller'])),
    task: z.array(z.enum(['setup', 'daily-use', 'configuration', 'troubleshooting', 'security'])),
    feature: z.string().optional(),
    order: z.number().optional().default(999),
  }),
});

const pages = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/pages' }),
  schema: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    description: z.string().optional(),
  }),
});

const slides = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/slides' }),
  schema: z.object({
    title: z.string(),
    author: z.string().optional(),
    date: z.coerce.date().optional(),
    event: z.string().optional(),
    description: z.string().optional(),
    theme: z.string().optional().default('dark'),
  }),
});

const blog = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/blog' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    author: z.string().default('Llámenos Team'),
    authorUrl: z.string().optional(),
    tags: z.array(z.string()).default([]),
    coverImage: z.string().optional(),
    draft: z.boolean().default(false),
    featured: z.boolean().default(false),
  }),
});

export const collections = { docs, guides, pages, slides, blog };
