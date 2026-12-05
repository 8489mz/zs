import { useState } from 'react';
import type { StockCountItem, StockTransfer, StockTransferItem } from '@/types/domain';
import type { InventoryStatusFilter } from '@/features/inventory/utils/inventory-mappers';
import { EMPTY_STOCK_COUNT_FORM, loadStockCountDraft } from '@/features/inventory/lib/stock-count-draft';

export type TransferActionConfirmState = {
  action: 'receive' | 'cancel';
  transfers: StockTransfer[];
};

export type PostSessionConfirmState = {
  sessionIds: string[];
};

export function useInventoryWorkspaceState() {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<InventoryStatusFilter>('all');
  const [locationFilter, setLocationFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('');
  const [transferFilter, setTransferFilter] = useState<'all' | 'sent' | 'received' | 'cancelled'>('all');
  const [sessionFilter, setSessionFilter] = useState<'all' | 'draft' | 'posted'>('all');
  const [selectedTransferId, setSelectedTransferId] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [transfersPage, setTransfersPage] = useState(1);
  const [transfersPageSize, setTransfersPageSize] = useState(10);
  const [sessionsPage, setSessionsPage] = useState(1);
  const [sessionsPageSize, setSessionsPageSize] = useState(8);
  const [damagedPage, setDamagedPage] = useState(1);
  const [damagedPageSize, setDamagedPageSize] = useState(10);
  const [transferForm, setTransferForm] = useState({ fromLocationId: '', toLocationId: '', note: '', recipientName: '', productId: '', qty: '1', serials: '', batchAllocations: '' });
  const [transferItems, setTransferItems] = useState<StockTransferItem[]>([]);
  const [countForm, setCountForm] = useState(() => loadStockCountDraft()?.form || { ...EMPTY_STOCK_COUNT_FORM });
  const [countItems, setCountItems] = useState<StockCountItem[]>(() => loadStockCountDraft()?.items || []);
  const [postingPin, setPostingPin] = useState('');
  const [createdTransfer, setCreatedTransfer] = useState<StockTransfer | null>(null);
  const [transferActionConfirm, setTransferActionConfirm] = useState<TransferActionConfirmState | null>(null);
  const [postSessionConfirm, setPostSessionConfirm] = useState<PostSessionConfirmState | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [selectedTransferIds, setSelectedTransferIds] = useState<string[]>([]);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [inventoryPage, setInventoryPage] = useState(1);
  const [inventoryPageSize, setInventoryPageSize] = useState(50);

  return {
    search,
    setSearch,
    statusFilter,
    setStatusFilter,
    locationFilter,
    setLocationFilter,
    categoryFilter,
    setCategoryFilter,
    supplierFilter,
    setSupplierFilter,
    transferFilter,
    setTransferFilter,
    sessionFilter,
    setSessionFilter,
    selectedTransferId,
    setSelectedTransferId,
    selectedSessionId,
    setSelectedSessionId,
    transfersPage,
    setTransfersPage,
    transfersPageSize,
    setTransfersPageSize,
    sessionsPage,
    setSessionsPage,
    sessionsPageSize,
    setSessionsPageSize,
    damagedPage,
    setDamagedPage,
    damagedPageSize,
    setDamagedPageSize,
    transferForm,
    setTransferForm,
    transferItems,
    setTransferItems,
    countForm,
    setCountForm,
    countItems,
    setCountItems,
    postingPin,
    setPostingPin,
    createdTransfer,
    setCreatedTransfer,
    transferActionConfirm,
    setTransferActionConfirm,
    postSessionConfirm,
    setPostSessionConfirm,
    copyFeedback,
    setCopyFeedback,
    selectedTransferIds,
    setSelectedTransferIds,
    selectedSessionIds,
    setSelectedSessionIds,
    inventoryPage,
    setInventoryPage,
    inventoryPageSize,
    setInventoryPageSize,
  };
}
