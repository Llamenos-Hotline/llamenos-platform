import { request, hp, activeHubPath } from './client'
import type { CreateEntityTypeBody, TemplateSummary } from '@protocol/schemas/entity-schema'
import type { EntityTypeDefinition, EntityFieldDefinition, EnumOption, EntityCategory } from '@protocol/schemas'
import type { EnabledResponse, EntityTemplateCustomizeBody, EntityTypeListResponse, OkResponse, TemplateApplyResponse, TemplateListResponse, UpdateEntityTypeBody } from '@protocol/schemas'

export type { EntityTypeDefinition, EntityFieldDefinition, EnumOption, EntityCategory }
export type { CreateEntityTypeBody }
export type { TemplateSummary }

// --- Case Management (CMS) ---

export async function getCaseManagementEnabled() {
  return request<EnabledResponse>(hp('/settings/cms/case-management'))
}

export async function setCaseManagementEnabled(enabled: boolean) {
  return request<EnabledResponse>(hp('/settings/cms/case-management'), {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  })
}

// Entity types are a hub's own rows: the list names the active hub or is not sent
// (#3683). Unscoped, the server used to answer with every hub's types.
export async function listEntityTypes() {
  return request<EntityTypeListResponse>(activeHubPath('/settings/cms/entity-types'))
}

export async function createEntityType(body: CreateEntityTypeBody) {
  return request<EntityTypeDefinition>(hp('/settings/cms/entity-types'), {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function updateEntityType(id: string, body: UpdateEntityTypeBody) {
  return request<EntityTypeDefinition>(hp(`/settings/cms/entity-types/${id}`), {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export async function customizeEntityType(
  id: string,
  body: EntityTemplateCustomizeBody,
) {
  return request<EntityTypeDefinition>(hp(`/settings/cms/entity-types/${id}/customize`), {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
}

export async function deleteEntityType(id: string) {
  return request<OkResponse>(hp(`/settings/cms/entity-types/${id}`), {
    method: 'DELETE',
  })
}

export async function listTemplates() {
  return request<TemplateListResponse>(hp('/settings/cms/templates'))
}

// Applying a template writes the hub's entity, relationship and report types. Unscoped it
// wrote them under the platform scope (hub ''), not the hub being administered (#3683).
export async function applyTemplate(templateId: string) {
  return request<TemplateApplyResponse>(activeHubPath('/settings/cms/templates/apply'), {
    method: 'POST',
    body: JSON.stringify({ templateId }),
    headers: { 'Content-Type': 'application/json' },
  })
}

export async function getTemplateDetails(templateId: string) {
  return request<{
    id: string
    name: string
    description: string
    suggestedRoles?: Array<{ name: string; slug: string; description: string; permissions: string[] }>
  }>(hp(`/settings/cms/templates/${templateId}`))
}
