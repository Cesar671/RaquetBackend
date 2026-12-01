export type Court = {
  id: number
  name: string
  occupiedHours: Record<string, string[]>
}

export type Booking = {
  date: string
  courtId: number
  hours: string[]
}

export type ConsumptionPaymentMethod = 'qr' | 'cash'

export type DepositPayment = {
  id: string
  amount: number
  paymentMethod?: ConsumptionPaymentMethod
  receivedAt: string
}

export type ConsumptionCharge = {
  id: string
  kind: 'product' | 'extension'
  productId?: string
  category?: 'sweets' | 'drinks' | 'other'
  bookingDate?: string
  courtId?: number
  bookingHours?: string[]
  hours?: string[]
  name: string
  description: string
  quantity: number
  unitPrice: number
  amount: number
  paid: boolean
  paymentMethod?: ConsumptionPaymentMethod | 'account'
  accountPaidAmount?: number
  discountAmount?: number
  balanceAmount?: number
  createdAt: string
  paidAt?: string
}

export type CheckoutPayment = {
  id: string
  amount: number
  qrAmount: number
  cashAmount: number
  createdAt: string
  courtAllocatedAmount?: number
  chargeAllocations?: Array<{ chargeId: string; amount: number }>
}

export type ReservationDiscount = {
  type: 'amount' | 'percent'
  value: number
  reason: string
}

export type AddConsumptionInput = {
  items: Array<{
    productId: string
    quantity: number
    description?: string
  }>
  paid: boolean
  paymentMethod?: ConsumptionPaymentMethod
}

export type ExtendReservationInput = {
  date: string
  courtId: number
  hours: string[]
  minutes: number
  paid: boolean
  paymentMethod?: ConsumptionPaymentMethod
}

export type CheckoutReservationInput = {
  qrAmount: number
  cashAmount: number
  discount?: ReservationDiscount
}

export type CreateReservationInput = {
  bookings: Booking[]
  reservationName: string
  phone: string
  gameType: 'Wally' | 'Raquet'
  ballProvidedByVenue?: boolean
  paymentMethod: string
}

export type CreateAdminReservationInput = Omit<CreateReservationInput, 'paymentMethod'> & {
  depositAmount?: number
  depositPaymentMethod?: ConsumptionPaymentMethod
}

export type Reservation = {
  id: string
  isOtherSalesAccount?: boolean
  accountDate?: string
  reservationName: string
  phone: string
  gameType: 'Wally' | 'Raquet'
  ballProvidedByVenue?: boolean
  paymentMethod?: string
  depositAmount?: number
  depositPaymentMethod?: ConsumptionPaymentMethod
  depositReceivedAt?: string
  depositPayments?: DepositPayment[]
  courtHourlyRate?: number
  courtAmount?: number
  consumptionCharges?: ConsumptionCharge[]
  checkoutPayments?: CheckoutPayment[]
  discount?: ReservationDiscount
  bookings: Booking[]
  createdAt: string
  status?: 'pending' | 'confirmed' | 'cancelled' | 'completed'
  whatsappDelivery?: {
    status: 'sent' | 'failed' | 'not-configured'
    provider: 'meta-whatsapp-cloud-api'
    recipient: string
    error?: string
    missingConfiguration?: string[]
  }
}

export type CashDayClosure = {
  date: string
  closedAt: string
}
