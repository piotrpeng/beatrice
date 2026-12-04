import { teamApi } from '../api';

const goalUrl = (id: string) => `/team/v1/goals/${encodeURIComponent(id)}`;

export const goalApi = {
  patch: (id: string, body: Record<string, unknown>) => teamApi.patch(goalUrl(id), body),
  resume: (id: string, content?: string) => teamApi.post(`${goalUrl(id)}/resume`, content ? { content } : {}),
  comment: (id: string, content: string) => teamApi.post(`${goalUrl(id)}/comments`, { content }),
};
