// CodeMirror picks between its own light and dark base rules (tooltips, special characters, panels) with the
// `darkTheme` facet, not with prefers-color-scheme: this follows the system for it.
import { Compartment, type Extension, type StateEffect } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';

const compartment = new Compartment();
const system = (): MediaQueryList => window.matchMedia('(prefers-color-scheme: dark)');

/** Puts the editor on the system's current theme. For a state that was parked while the theme changed. */
export const systemThemeEffect = (): StateEffect<unknown> => compartment.reconfigure(EditorView.darkTheme.of(system().matches));

/** The editor follows the system's light or dark theme, also when it changes with the editor open. */
export function systemTheme(): Extension {
  return [
    compartment.of(EditorView.darkTheme.of(system().matches)),
    ViewPlugin.define((view) => {
      const query = system();
      const follow = (): void => view.dispatch({ effects: systemThemeEffect() });
      query.addEventListener('change', follow);
      return { destroy: () => query.removeEventListener('change', follow) };
    }),
  ];
}
