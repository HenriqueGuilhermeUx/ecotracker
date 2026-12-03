# ECOT Checkout — compensação por pedido

Status: piloto (P0). Nenhuma rota deste módulo compra ou aposenta créditos.

## Ideia

Um parceiro (loja, plataforma, transportadora) informa um pedido e os kg de CO₂e a compensar.
O EcoTracker tira esses kg de um **lote já aposentado** no registro de origem e devolve um
código ECOT com o link de um comprovante público. No fim do mês, o extrato serve de base para a fatura.

## Regras que o banco garante

| Regra | Como |
| --- | --- |
| Nunca alocar mais do que foi aposentado | `CHECK (allocated_g <= total_g)` em `ecot_checkout_pools` |
| Lote `live` precisa de evidência pública | `retirement_url` https obrigatório (`ecot_pool_live_needs_evidence`) |
| Uma aposentadoria só entra uma vez | `UNIQUE (environment, registry, retirement_reference)` |
| Um pedido = uma compensação | `UNIQUE (partner_id, environment, external_order_id)` |
| Teste não usa lote real e vice-versa | trigger `guard_ecot_checkout_environment` |

Unidade interna: **gramas** (`BIGINT`). O ECOT de checkout não vai para carteira, não é transferível
e não é registrado em blockchain: é um comprovante de alocação, não um ativo.

## Operação (admin)

Todas as rotas abaixo exigem o token de admin (`Authorization: Bearer <token>`).

1. **Aposentar créditos fora do sistema** (Carbonmark, registro, fornecedor) e guardar o link público da aposentadoria.
2. **Registrar o lote aposentado**:

```bash
curl -X POST $API/api/admin/ecot-checkout/pools -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" -d '{
  "environment": "live",
  "registry": "Verra",
  "projectName": "Nome oficial do projeto",
  "registryProjectId": "VCS 1234",
  "projectUrl": "https://registry.verra.org/...",
  "vintage": "2021",
  "creditType": "avoidance",
  "retirementReference": "ID da aposentadoria",
  "retirementUrl": "https://registry.verra.org/... (link público)",
  "retirementSerials": "faixa de seriais aposentados",
  "retiredAt": "2026-12-10",
  "beneficiary": "EcoTracker / Alternative Ventures — programa ECOT Checkout",
  "totalKg": 20000,
  "costBrl": 1600
}'
```

Para testes, use `"environment": "test"` (link de aposentadoria opcional; comprovantes saem marcados como TESTE).

3. **Cadastrar o parceiro**: `POST /api/admin/ecot-checkout/partners` com `name`, `displayName` (aparece no comprovante),
   `contactEmail` e, opcional, `pricePerKgBrl` (padrão 0,25).
4. **Gerar chave**: `POST /api/admin/ecot-checkout/partners/{publicId}/keys` com `{"environment":"test"}` ou `"live"`.
   A chave completa aparece **uma única vez**; o banco guarda só o hash. Revogar: `POST /api/admin/ecot-checkout/keys/{id}/revoke`.
5. **Acompanhar**: `GET /api/admin/ecot-checkout/overview` (parceiros, lotes, saldo e alerta de saldo baixo abaixo de 20%).
6. **Fechar o mês**: `GET /api/admin/ecot-checkout/partners/{publicId}/statement?month=2026-12&format=csv`.

Outras: `PATCH /api/admin/ecot-checkout/partners/{publicId}` (status, preço, nome exibido) e
`POST /api/admin/ecot-checkout/pools/{publicCode}/close`.

## API do parceiro

Chamadas servidor a servidor. **A chave nunca deve ir para o navegador ou para o app do cliente.**
Autenticação: `Authorization: Bearer ecot_live_...` (ou `X-ECOT-Key`). Limite: 1.200 requisições por minuto por chave.
Chaves `ecot_test_...` usam só lotes de teste.

### Compensar um pedido

`POST /api/ecot/v1/compensations`

```json
{ "orderId": "PED-10293", "kg": 2.4 }
```

ou, para o EcoTracker estimar:

```json
{ "orderId": "PED-10293", "weightKg": 1.2, "distanceKm": 430 }
```

Resposta `201` (criada) ou `200` (mesmo pedido de novo, `idempotent: true`):

```json
{
  "code": "6f1c…",
  "orderId": "PED-10293",
  "environment": "live",
  "status": "compensated",
  "kg": 2.4,
  "method": "declared",
  "pricePerKgBrl": 0.25,
  "amountBrl": 0.6,
  "receiptUrl": "https://…/api/ecot/r/6f1c…",
  "project": { "name": "…", "registry": "Verra", "retirementReference": "…" }
}
```

Erros com `code`: `INVALID_REQUEST`, `AMOUNT_TOO_LARGE`, `ORDER_ALREADY_COMPENSATED` (mesmo pedido com outra quantidade),
`ORDER_VOIDED`, `INSUFFICIENT_RETIRED_BALANCE` (sem saldo aposentado: o pedido não é compensado), `RATE_LIMITED`.

### Outras rotas

| Rota | Para quê |
| --- | --- |
| `GET /api/ecot/v1/compensations/{code}` | Consultar uma compensação |
| `POST /api/ecot/v1/compensations/{code}/void` | Anular (pedido cancelado ou devolvido). Só no mesmo mês; os kg voltam ao lote |
| `GET /api/ecot/v1/estimate?kg=…` ou `?weightKg=…&distanceKm=…` | Prévia de kg e preço, sem alocar |
| `GET /api/ecot/v1/statement?month=AAAA-MM[&format=csv]` | Extrato do mês |

### Comprovante público

- `GET /api/ecot/r/{code}` — página HTML para o cliente final (selo no checkout, e-mail ou rastreio).
- `GET /api/ecot/receipts/{code}` — mesmos dados em JSON.

Mostra kg, data, nome de exibição do parceiro, projeto, registro, tipo de crédito, safra e a referência
da aposentadoria com link. Não mostra nenhum dado pessoal do comprador.

## Metodologia de estimativa — PROVISÓRIA

Quando o parceiro envia `weightKg` + `distanceKm`:

```
kg CO2e = (peso_kg / 1000) × distância_km × FATOR_TRANSPORTE + FATOR_ÚLTIMA_MILHA
```

| Variável | Padrão | Significado |
| --- | --- | --- |
| `ECOT_CHECKOUT_LINEHAUL_KGCO2E_PER_TKM` | 0,1 | kg CO₂e por tonelada-km no transporte rodoviário |
| `ECOT_CHECKOUT_LAST_MILE_KGCO2E_PER_PARCEL` | 0,5 | kg CO₂e fixos por encomenda (última milha) |
| `ECOT_CHECKOUT_METHODOLOGY_VERSION` | `provisional-2026-12` | versão gravada em cada compensação |
| `ECOT_CHECKOUT_MAX_KG_PER_ORDER` | 10000 | limite por pedido |

**Antes de qualquer uso `live` com estimativa**, validar os dois fatores contra uma referência publicada
(por exemplo, o GLEC Framework ou fatores nacionais de transporte), publicar a fonte e trocar a versão.
Quem já calcula as próprias emissões (transportadora por CT-e) deve enviar `kg` (método `declared`).

## Alegações permitidas

- "Esta entrega teve X kg de CO₂e compensados", com o link do comprovante.
- Não usar "loja carbono neutro" quando só a entrega foi compensada.
- Validar o texto do selo e os termos do parceiro com assessoria jurídica antes do piloto.

## Fora deste P0

Painel do parceiro, app Nuvemshop, emissão automática de NFS-e, alerta de saldo por e-mail e compra
automática de novos lotes.
