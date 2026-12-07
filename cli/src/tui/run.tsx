import { render } from 'ink'
import { App, type AppProps } from './App'

/** Open the dashboard and wait until it's closed (q, Esc or Ctrl-C). */
export async function runTui(props: AppProps): Promise<void> {
  // The alternate screen leaves nothing in the terminal's scrollback.
  const instance = render(<App {...props} />, { alternateScreen: true })
  await instance.waitUntilExit()
}
