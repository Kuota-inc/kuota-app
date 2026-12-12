// Registro modular de herramientas MCP v5.4 (25 herramientas: 14 descubrimiento semántico/compra + 11 administración de tienda, catálogo y conciliación bancaria).
export const MCP_TOOLS = [
  {
    name: 'search_merchants',
    description: 'Descubre comercios verificados en Perú dentro de la red Kuota filtrando por texto, categoría, distrito o zona.',
    inputSchema: { type: 'object', properties: { q: { type: 'string' }, category: { type: 'string' }, district: { type: 'string' } } }
  },
  {
    name: 'search_catalog',
    description: 'Búsqueda semántica vectorial híbrida multi-comercio en PostgreSQL (intención, sinónimos peruanos y FTS español) con precio en soles (IGV incluido), stock disponible, presupuesto máximo y distrito.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Consulta en lenguaje natural o intención de compra (ej. "algo abrigador para el frío", "camiseta fresca de algodón").' },
        slug: { type: 'string' },
        category: { type: 'string' },
        collection: { type: 'string' },
        district: { type: 'string' },
        presupuesto_max_soles: { type: 'number' },
        max_price_cents: { type: 'integer' },
        in_stock_only: { type: 'boolean' }
      }
    }
  },
  {
    name: 'create_checkout',
    description: 'Abre una sesión de checkout con estado persistente (Persona ↔ Comercio ↔ Cotización) con reserva de precios por 30 minutos. Valida los límites de gasto configurados del comprador.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: { product_id: { type: 'string' }, qty: { type: 'integer' } }, required: ['product_id', 'qty'] } },
        delivery_type: { type: 'string', enum: ['PICKUP', 'LOCAL', 'PROVINCE'] },
        district: { type: 'string' },
        delivery_address: { type: 'string' },
        buyer_name: { type: 'string' },
        buyer_phone: { type: 'string' },
        mandate_id: { type: 'string' },
        idempotency_key: { type: 'string', description: 'Clave única de idempotencia para evitar duplicados ante reintentos de la IA.' }
      },
      required: ['slug', 'items']
    }
  },
  {
    name: 'get_checkout',
    description: 'Consulta el estado actualizado de una sesión de checkout reconciliada con el pedido real del comercio.',
    inputSchema: { type: 'object', properties: { checkout_id: { type: 'string' } }, required: ['checkout_id'] }
  },
  {
    name: 'update_checkout',
    description: 'Actualiza productos, dirección, método de entrega, comprobante o mandato AP2 dentro de una sesión de checkout abierta.',
    inputSchema: {
      type: 'object',
      properties: {
        checkout_id: { type: 'string' },
        items: { type: 'array' },
        delivery_type: { type: 'string', enum: ['PICKUP', 'LOCAL', 'PROVINCE'] },
        delivery_district: { type: 'string' },
        delivery_address: { type: 'string' },
        mandate_id: { type: 'string' },
        payment_proof_ref: { type: 'string' }
      },
      required: ['checkout_id']
    }
  },
  {
    name: 'complete_checkout',
    description: 'Confirma el checkout validando límites obligatorios del comprador e idempotencia, y genera orden de pago 360 Pay (Yape/Plin/bancos sin recarga de saldo) con boleta SUNAT.',
    inputSchema: {
      type: 'object',
      properties: {
        checkout_id: { type: 'string' },
        mandate_id: { type: 'string' },
        buyer_name: { type: 'string' },
        idempotency_key: { type: 'string', description: 'Clave única de idempotencia para evitar generar órdenes 360 Pay duplicadas.' }
      },
      required: ['checkout_id']
    }
  },
  {
    name: 'cancel_checkout',
    description: 'Cancela una sesión de checkout abierta o pedido antes del pago y libera el stock reservado.',
    inputSchema: { type: 'object', properties: { checkout_id: { type: 'string' }, reason: { type: 'string' } }, required: ['checkout_id'] }
  },
  {
    name: 'store.describe',
    description: 'Devuelve ficha pública, métodos de entrega, políticas y capacidades de una tienda Kuota por slug.',
    inputSchema: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] }
  },
  {
    name: 'catalog.search',
    description: 'Busca productos con precio en soles (con IGV), stock disponible, variantes y fotos en una tienda o en toda la red Kuota.',
    inputSchema: { type: 'object', properties: { slug: { type: 'string' }, texto: { type: 'string' }, categoria: { type: 'string' }, zona: { type: 'string' } } }
  },
  {
    name: 'cart.quote',
    description: 'Arma carrito, valida stock y cotiza envío y total final en soles con vencimiento de 30 minutos.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: { product_id: { type: 'string' }, qty: { type: 'integer' } }, required: ['product_id', 'qty'] } },
        delivery_type: { type: 'string', enum: ['PICKUP', 'LOCAL', 'PROVINCE'] },
        district: { type: 'string' }
      },
      required: ['slug', 'items']
    }
  },
  {
    name: 'order.create',
    description: 'Crea un pedido en estado Por pagar validando límites del comprador e idempotencia, reserva stock y genera la orden de pago 360 Pay (Modo A: el usuario paga en su banco/Yape).',
    inputSchema: {
      type: 'object',
      properties: {
        quote_id: { type: 'string' },
        slug: { type: 'string' },
        items: { type: 'array' },
        buyer_name: { type: 'string' },
        buyer_phone: { type: 'string' },
        delivery_type: { type: 'string', enum: ['PICKUP', 'LOCAL', 'PROVINCE'] },
        delivery_address: { type: 'string' },
        delivery_district: { type: 'string' },
        idempotency_key: { type: 'string', description: 'Clave única de idempotencia anti-duplicados.' }
      },
      required: ['buyer_name']
    }
  },
  {
    name: 'order.payment',
    description: 'Obtiene el código de pago, QR, link y vencimiento de 360 Pay para mostrar al usuario.',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] }
  },
  {
    name: 'order.status',
    description: 'Consulta estado del pedido, boleta electrónica y código de entrega.',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] }
  },
  {
    name: 'order.cancel',
    description: 'Cancela un pedido antes del pago, libera stock reservado y anula el cupón 360 Pay.',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' }, reason: { type: 'string' } }, required: ['order_id'] }
  },
  {
    name: 'merchant_get_store',
    description: 'Consulta la configuración de la Tienda Agéntica, catálogo y pedidos recientes del comercio autenticado (OAuth 2.1 / Bearer kmc_...).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'merchant_upsert_store',
    description: 'Crea o actualiza la Tienda Agéntica del comercio (título, slug, colores, horario, WhatsApp, modo de agentes) sincronizando con la app y Studio.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        slug: { type: 'string' },
        tagline: { type: 'string' },
        hero_title: { type: 'string' },
        hero_subtitle: { type: 'string' },
        whatsapp_phone: { type: 'string' },
        theme_color: { type: 'string' },
        schedule_text: { type: 'string' },
        agents_mode: { type: 'string', enum: ['ALL', 'KUOTA_ONLY', 'NONE'] },
        publish: { type: 'boolean' },
        idempotency_key: { type: 'string' }
      }
    }
  },
  {
    name: 'merchant_create_product',
    description: 'Crea un producto publicado atómicamente en el catálogo móvil y la tienda web (/t/:slug) sincronizando por SSE. Soporta idempotency_key.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        price_soles: { type: 'number' },
        price_cents: { type: 'number' },
        stock: { type: 'number' },
        category: { type: 'string' },
        description: { type: 'string' },
        photo_url: { type: 'string' },
        photos: { type: 'array', items: { type: 'string' } },
        sku: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        variants: { type: 'array', items: { type: 'object' } },
        idempotency_key: { type: 'string' }
      },
      required: ['name']
    }
  },
  {
    name: 'merchant_update_product',
    description: 'Actualiza precio, stock, descripción, foto o visibilidad de un producto existente del comercio sincronizando al instante con la app y Studio.',
    inputSchema: {
      type: 'object',
      properties: {
        product_id: { type: 'string' },
        name: { type: 'string' },
        price_soles: { type: 'number' },
        price_cents: { type: 'number' },
        stock: { type: 'number' },
        category: { type: 'string' },
        description: { type: 'string' },
        photo_url: { type: 'string' },
        photos: { type: 'array', items: { type: 'string' } },
        visible: { type: 'boolean' },
        idempotency_key: { type: 'string' }
      },
      required: ['product_id']
    }
  },
  {
    name: 'merchant_delete_product',
    description: 'Elimina un producto del catálogo móvil y lo archiva en la tienda web sincronizando por SSE.',
    inputSchema: {
      type: 'object',
      properties: { product_id: { type: 'string' }, idempotency_key: { type: 'string' } },
      required: ['product_id']
    }
  },
  {
    name: 'merchant_bulk_upsert_products',
    description: 'Crea o actualiza en lote hasta 100 productos en una sola transacción (ideal para cargar una lista, catálogo o Excel completo desde Claude/ChatGPT). Empareja por SKU o nombre.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['upsert', 'create_only'], description: 'upsert (predeterminado) actualiza si ya existe mismo SKU o nombre; create_only omite duplicados.' },
        items: {
          type: 'array',
          description: 'Lista de hasta 100 productos con name, price_soles o price_cents, stock, category, description, sku, photo_url, tags, variants.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              price_soles: { type: 'number' },
              price_cents: { type: 'number' },
              stock: { type: 'number' },
              category: { type: 'string' },
              description: { type: 'string' },
              sku: { type: 'string' },
              photo_url: { type: 'string' },
              photos: { type: 'array', items: { type: 'string' } },
              tags: { type: 'array', items: { type: 'string' } },
              variants: { type: 'array', items: { type: 'object' } },
              visible: { type: 'boolean' }
            },
            required: ['name']
          }
        },
        idempotency_key: { type: 'string' }
      },
      required: ['items']
    }
  },
  {
    name: 'merchant_upload_product_photo',
    description: 'Sube y aloja directamente en Kuota una foto de producto (JPEG, PNG o WebP en base64, máx. 900 KB) y opcionalmente la asigna a un producto existente sincronizando por SSE.',
    inputSchema: {
      type: 'object',
      properties: {
        image_base64: { type: 'string', description: 'Imagen en formato data:image/...;base64,... o base64 puro (JPEG, PNG o WebP).' },
        product_id: { type: 'string', description: 'Opcional: ID del producto al que se agregará esta foto automáticamente.' },
        replace_existing: { type: 'boolean', description: 'Si true, reemplaza las fotos actuales del producto; si false, la coloca como foto principal.' },
        idempotency_key: { type: 'string' }
      },
      required: ['image_base64']
    }
  },
  {
    name: 'merchant_list_orders',
    description: 'Lista los pedidos recientes de la Tienda Agéntica del comercio autenticado.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filtro opcional: PENDING_PAYMENT, PAID, ACCEPTED, SHIPPED, DELIVERED, CANCELLED' },
        limit: { type: 'number' }
      }
    }
  },
  {
    name: 'merchant_update_order_status',
    description: 'Acepta, marca en camino o rechaza un pedido de tu tienda sincronizando con la app, Studio y WhatsApp del comprador.',
    inputSchema: {
      type: 'object',
      properties: {
        order_id: { type: 'string' },
        action: { type: 'string', enum: ['accept', 'ship', 'reject'] },
        reason: { type: 'string' },
        idempotency_key: { type: 'string' }
      },
      required: ['order_id', 'action']
    }
  },
  {
    name: 'merchant_reconcile_status',
    description: 'Consulta el tablero de conciliación bancaria en tiempo real: vouchers de WhatsApp cruzados automáticamente contra Yape/Plin/Bancos, pendientes de revisión y alertas de vouchers duplicados.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'merchant_import_bank_statement',
    description: 'Importa un extracto bancario CSV o lista JSON (BCP, BBVA, Interbank, Scotiabank, Yape, Plin) y ejecuta el cruce automático en tiempo real contra vouchers de WhatsApp y pedidos pendientes.',
    inputSchema: {
      type: 'object',
      properties: {
        csv: { type: 'string', description: 'Texto CSV del estado de cuenta bancario (columnas fecha, descripción, abono/monto, operación, pagador).' },
        default_bank: { type: 'string', description: 'Banco por defecto: BCP, BBVA, INTERBANK, SCOTIABANK, YAPE o PLIN.' },
        entries: {
          type: 'array',
          description: 'Alternativa estructurada al CSV: arreglo de abonos bancarios.',
          items: {
            type: 'object',
            properties: {
              bank_name: { type: 'string' },
              channel: { type: 'string', enum: ['YAPE', 'PLIN', 'BANK'] },
              amount_soles: { type: 'number' },
              amount_cents: { type: 'number' },
              operation_ref: { type: 'string' },
              security_code: { type: 'string' },
              payer_name: { type: 'string' },
              description: { type: 'string' },
              occurred_at: { type: 'string' }
            }
          }
        },
        idempotency_key: { type: 'string' }
      }
    }
  }
];

export const UCP_OPERATIONS = MCP_TOOLS.map((t) => t.name);

export const MUTATING_MCP_TOOLS = new Set([
  'create_checkout',
  'complete_checkout',
  'order.create',
  'merchant_upsert_store',
  'merchant_create_product',
  'merchant_update_product',
  'merchant_delete_product',
  'merchant_bulk_upsert_products',
  'merchant_upload_product_photo',
  'merchant_update_order_status',
  'merchant_import_bank_statement'
]);
