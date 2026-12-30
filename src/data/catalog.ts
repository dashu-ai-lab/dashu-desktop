import type { CatalogPort, ResourceFact } from '../application/ports';
import type { PartitionState } from '../domain/partition';
import { isRecord, isValidId, partitionFromError, requestV2, V2RequestError } from './http';

function isResourceFact(value: unknown): value is ResourceFact {
  return (
    isRecord(value) &&
    isValidId(value.resource_id ?? value.id) &&
    typeof value.name === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.status === 'string'
  );
}

export function createCatalogAdapter(getToken: () => string, fetcher?: typeof fetch): CatalogPort {
  return {
    runtimeCatalogAvailable: false,
    async listResources(
      cursor,
    ): Promise<PartitionState<{ items: readonly ResourceFact[]; nextCursor: string | null }>> {
      try {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        const reply = await requestV2<unknown>('GET', `/api/v2/resources${query}`, getToken(), {
          fetcher,
        });
        const data = isRecord(reply.data) ? reply.data : {};
        const items = Array.isArray(data.items) ? data.items.filter(isResourceFact) : [];
        return {
          status: 'ready',
          data: {
            items,
            nextCursor: typeof data.next_cursor === 'string' ? data.next_cursor : null,
          },
          partial: Array.isArray(data.items) && items.length !== data.items.length,
        };
      } catch (error) {
        return partitionFromError(error);
      }
    },
    async getResource(resourceId): Promise<PartitionState<ResourceFact>> {
      if (!isValidId(resourceId)) return { status: 'unconnected', message: '资源编号无效。' };
      try {
        const reply = await requestV2<unknown>(
          'GET',
          `/api/v2/resources/${encodeURIComponent(resourceId)}`,
          getToken(),
          { fetcher },
        );
        if (!isResourceFact(reply.data)) {
          return partitionFromError(
            new V2RequestError(0, 'INVALID_RESOURCE', {
              category: 'externalUnknown',
              localDiagnosticId: 'local-invalid-resource',
            }),
          );
        }
        return { status: 'ready', data: reply.data };
      } catch (error) {
        return partitionFromError(error);
      }
    },
  };
}
