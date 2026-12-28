/** Selector helpers shared by the script sandbox and the extension worker. */
export {
  getByAltTextSelector,
  getByLabelSelector,
  getByPlaceholderSelector,
  getByRoleSelector,
  getByTestIdSelector,
  getByTextSelector,
  getByTitleSelector,
  type ByRoleOptions,
} from '@playwright-isomorphic/locatorUtils';
export { splitSelectorByFrame, stringifySelector } from '@playwright-isomorphic/selectorParser';
export { escapeForTextSelector } from '@playwright-isomorphic/stringUtils';
