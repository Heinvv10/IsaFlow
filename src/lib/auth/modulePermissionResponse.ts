/**
 * Answers a ModulePermissionDeniedError (permissionService.assertModulePermission) 403 with its message; anything
 * else is left to the caller. Raised before any write, so withAuth's COMMIT of the 4xx keeps nothing.
 */
import type { NextApiResponse } from 'next';
import { apiResponse } from '@/lib/apiResponse';
import { ModulePermissionDeniedError } from './permissionService';

export function respondIfModulePermissionDenied(res: NextApiResponse, err: unknown): boolean {
  if (!(err instanceof ModulePermissionDeniedError)) return false;
  apiResponse.forbidden(res, err.message);
  return true;
}
