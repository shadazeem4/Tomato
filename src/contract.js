export function fail(statusCode, code, message) {
  throw Object.assign(new Error(message), { statusCode, code });
}

export function object(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const id = { type: 'string', format: 'uuid' };
export const amount = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
export const point = object({
  lat: { type: 'number', minimum: -90, maximum: 90 },
  lng: { type: 'number', minimum: -180, maximum: 180 }
});

export const statuses = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
export const orderResponse = object({
  id,
  customer_id: id,
  restaurant_id: id,
  rider_id: { ...id, nullable: true },
  status: { type: 'string', enum: statuses },
  total: amount,
  paid: { type: 'boolean' },
  delivery_location: point,
  created_at: { type: 'integer' },
  updated_at: { type: 'integer' }
});
