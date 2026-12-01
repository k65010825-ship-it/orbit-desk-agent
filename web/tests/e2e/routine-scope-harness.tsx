import { createRoot } from 'react-dom/client';
import { RoutineComposer } from '../../src/components/goals/RoutineComposer';
import { useAuthStore, type UserPublic } from '../../src/stores/auth';
function user(id: string) {
  return { id, username: id, role: 'admin', status: 'active' } as UserPublic;
}
useAuthStore.setState({
  authenticated: true,
  initialized: true,
  user: user('account-a'),
});
function App() {
  const owner = useAuthStore((state) => state.user!.id);
  return (
    <main>
      <button
        onClick={() => useAuthStore.setState({ user: user('account-a') })}
      >
        账户 A
      </button>
      <button
        onClick={() => useAuthStore.setState({ user: user('account-b') })}
      >
        账户 B
      </button>
      <RoutineComposer
        key={owner}
        ownerId={owner}
        workspaces={[
          {
            jid: 'web:home',
            name: 'Home',
            profileId: 'dot',
            profileName: 'Dot',
          },
        ]}
        onCreated={() => {}}
      />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
