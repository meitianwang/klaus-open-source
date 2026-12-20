import type { Data } from '../visuals/data';

const id = {
  type: 'string',
  description: 'Novel Studio workspace UUID. Omit to target the current novel workspace or open one for the chat folder.',
};
const string = { type: 'string' };
const view = { type: 'string', enum: ['manuscript', 'world', 'plot', 'prose'] };

const props = {
  novel_open: {
    id,
    project_dir: string,
    title: string,
    view,
    chapter: string,
  },
  novel_refresh: {
    id,
    view,
    chapter: string,
  },
  novel_inspect: {
    id,
  },
  novel_preview: {
    id,
    view,
    chapter: string,
    output_path: string,
  },
};

export const NOVEL_STUDIO_TOOL_FIELDS: Record<string, readonly string[]> = Object.fromEntries(
  Object.entries(props).map(([name, properties]) => [name, Object.keys(properties)]),
);

export function novelStudioTools(): Data[] {
  const descriptions = {
    novel_open: 'Open or focus the right-side Novel Studio workbench for a novel directory in the chat workspace.',
    novel_refresh: 'Re-scan the novel directory on disk and synchronize live updates to the Novel Studio workbench.',
    novel_inspect: 'Read the active Novel Studio workbench state, current chapter, and novel progress metrics.',
    novel_preview: 'Capture the Novel Studio workbench view as a PNG image.',
  };
  return (Object.keys(props) as (keyof typeof props)[]).map(name => ({
    name,
    description: descriptions[name],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: props[name],
      required: [],
    },
  }));
}
