import { lazy, Suspense, type ComponentProps } from 'react';

const Body = lazy(() =>
  import('./TerminalTabBody').then(({ TerminalTabBody }) => ({ default: TerminalTabBody })),
);

export function LazyTerminalTabBody(props: ComponentProps<typeof Body>) {
  return (
    <Suspense fallback={null}>
      <Body {...props} />
    </Suspense>
  );
}
