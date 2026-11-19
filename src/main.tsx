import { startNewInstanceOnRefresh } from './lib/refreshInstance.ts'

// The store takes its instance id from the URL when it is created, so a refresh that starts a new
// instance has to settle the id before the app loads
startNewInstanceOnRefresh().finally(() => import('./root.tsx'))
