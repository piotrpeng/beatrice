import { AlarmClock, Bell, Bot, CircleUser, ListTodo, type LucideIcon } from 'lucide-react';

import type { IssueFilters } from '../issues/useIssues';

export const BUILTIN_VIEWS: readonly {
  key: 'all_issues' | 'my_work' | 'working' | 'subscribed' | 'snoozed';
  page: string;
  icon: LucideIcon;
  fixed?: IssueFilters;
}[] = [
  { key: 'all_issues', page: 'issues', icon: ListTodo },
  { key: 'my_work', page: 'issues?view=my_work', icon: CircleUser, fixed: { my_work: true } },
  { key: 'working', page: 'issues?view=working', icon: Bot, fixed: { working: true } },
  { key: 'subscribed', page: 'issues?view=subscribed', icon: Bell, fixed: { subscribed: true } },
  { key: 'snoozed', page: 'inbox?view=snoozed', icon: AlarmClock },
];
