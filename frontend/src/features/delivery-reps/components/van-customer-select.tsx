import { CustomSelect } from '@/shared/ui/custom-select';

export interface VanCustomerSelectOption {
  id: number | string;
  name: string;
  customerCode?: string;
  phone?: string;
}

export interface VanCustomerSelectProps {
  customers: VanCustomerSelectOption[];
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
  emptyLabel?: string;
  disabled?: boolean;
}

/**
 * INV-VAN-CUSTOMER-PICKER-SEARCH-ALL: the ONE van customer picker.
 * Every van screen that picks a customer from the route list (sale,
 * field return, damaged swap, pre-sales booking, packaging, new
 * invoice, sales history) renders this — one tap focuses (keyboard)
 * AND opens the names, typing filters by name/code. Options read the
 * full name first, then the code in brackets, nothing else (no debt
 * hint squeezing the name out). Never rebuild a native <select> or a
 * list-only CustomSelect for van customers.
 */
export function VanCustomerSelect({
  customers,
  value,
  onChange,
  placeholder,
  emptyLabel,
  disabled,
}: VanCustomerSelectProps) {
  return (
    <CustomSelect
      mobileListOnly={false}
      openOnFocus
      value={value}
      onChange={onChange}
      disabled={disabled}
      options={[
        ...(emptyLabel ? [{ value: '', label: emptyLabel }] : []),
        ...customers.map((c) => ({
          value: String(c.id),
          label: `${c.name}${c.customerCode ? ` [${c.customerCode.replace(/^#/, '')}]` : ''}`,
        })),
      ]}
      placeholder={placeholder}
    />
  );
}
