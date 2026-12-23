import { getStoredDriverToken } from '@/shared/api/driver-session-storage';

export function getDriverAuthHeaders() {
  const token = getStoredDriverToken();
  return { Authorization: `Bearer ${token || ''}` };
}
