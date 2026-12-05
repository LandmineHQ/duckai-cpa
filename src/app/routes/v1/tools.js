/** `/v1/tools/*` routes (v2.71): DeepSeek 兼容的 search / fetch。 */
import { handleFetch, handleSearch } from '../../../web-tools/index.js';
import { requireMethod } from '../../http/router.js';

export function createToolsRoutes() {
  return [
    {
      path: '/v1/tools/search',
      handler: async (ctx) => {
        requireMethod(ctx, ['POST'], 'POST');
        await handleSearch(ctx);
      }
    },
    {
      path: '/v1/tools/fetch',
      handler: async (ctx) => {
        requireMethod(ctx, ['POST'], 'POST');
        await handleFetch(ctx);
      }
    }
  ];
}

export default { createToolsRoutes };
