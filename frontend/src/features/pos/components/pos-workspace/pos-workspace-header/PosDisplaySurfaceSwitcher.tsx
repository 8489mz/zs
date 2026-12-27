import { DisplaySurfaceSwitcher } from '@/shared/components/DisplaySurfaceSwitcher';

export function PosDisplaySurfaceSwitcher({ onFocusSearch }: { onFocusSearch?: () => void }) {
  return <DisplaySurfaceSwitcher variant="pos" onFocusSearch={onFocusSearch} />;
}
