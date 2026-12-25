// What Back closes on a narrow screen before it leaves the chat (panel-history.js). One entry per
// layer: the nodes whose attributes show it opening and closing, whether it is open, and its own
// way of closing. Where several open at once, the one further down lies on top. Modal dialogs
// (设置, 确认, …) are not listed: every <dialog> takes part by itself, above these.
import { close as closeBrowser } from './browser.js';
import { cancelFileEditor, isEditingFile } from './file-editor.js';
import { closeFiles, closeReadFile } from './files.js';
import { closeNotifyInbox } from './notify-ui.js';
import { closeMention } from './palette.js';
import { closePops } from './popover-ui.js';
import { closeSide } from './side.js';
import { hide as hideTakeover } from './takeover.js';
import { closeTerminal } from './terminal.js';

const $ = (id) => document.getElementById(id);
const shown = (id, close) => ({ nodes: [$(id)], isOpen: () => !$(id).hidden, close });

export function temporaryLayers({ closeDrawer }) {
  const inFiles = () => !$('files-panel').hidden;
  return [
    shown('mention-pop', closeMention),
    shown('files-panel', () => closeFiles()),
    shown('term-panel', () => closeTerminal()),
    shown('browser-panel', () => closeBrowser()),
    shown('side-panel', () => closeSide()),
    // A file chosen in the tree or the search goes back there; one a reply led to closes with the panel.
    { nodes: [$('fp-view')], isOpen: () => inFiles() && !$('fp-view').hidden && 'browsed' in $('fp-view').dataset, close: closeReadFile },
    { nodes: [$('fp-editor')], isOpen: () => inFiles() && isEditingFile(), close: cancelFileEditor },
    { nodes: [document.body], isOpen: () => document.body.classList.contains('drawer-open'), close: closeDrawer },
    { nodes: [document.body], isOpen: () => document.body.classList.contains('tk-open'), close: hideTakeover },
    shown('notify-pop', () => closeNotifyInbox()),
    ...['model-pop', 'menu-pop', 'ctx-pop'].map((id) => shown(id, () => closePops(true))),
  ];
}
