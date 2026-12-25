import { CONTENT_TYPES } from '../../../domain/content-type.js';
import type { Category, Prompt } from '../../../domain/models.js';
import type { PublisherStats } from '../../../showcase/showcase-publisher.js';
import { CategoriesSection } from '../components/categories-section.js';
import { DigestSettingsCard, type DigestSettingsView } from '../components/digest-settings.js';
import { type ProviderOption, PromptRow } from '../components/prompt-row.js';
import { SettingRow, type SettingView } from '../components/setting-row.js';
import { ShowcaseAdminStatus } from '../components/showcase-admin.js';
import { Layout } from '../layout.js';

interface Props {
  prompts: Prompt[];
  categories: Category[];
  settings: SettingView[];
  digests: DigestSettingsView[];
  llmProviders: ProviderOption[];
  /** The showcase publisher's state, shown under its settings. */
  showcase: PublisherStats;
}

/** The settings group the showcase's connection test and publisher state belong to. */
const SHOWCASE_GROUP = 'Showcase';

export function AdminPage(props: Props) {
  const { prompts, categories, settings, digests, llmProviders } = props;
  const groups = Map.groupBy(settings, (setting) => setting.definition.group);
  return (
    <Layout title="Admin" section="admin">
      <div class="page-head">
        <h1>Admin</h1>
      </div>
      <section class="card">
        <h2 data-tip="Default prompt per content type; channels can override each one">Prompts</h2>
        {CONTENT_TYPES.map((type) => (
          <PromptRow
            baseUrl="/admin/prompts"
            contentType={type}
            prompt={prompts.find((prompt) => prompt.contentType === type) ?? null}
            llmProviders={llmProviders}
          />
        ))}
      </section>
      <DigestSettingsCard rows={digests} llmProviders={llmProviders} />
      <CategoriesSection categories={categories} />
      <section class="card">
        <h2 data-tip="Stored encrypted; secret values are never shown again">Integrations</h2>
        {[...groups].map(([group, rows]) => (
          <div class="settings-group">
            <h3>{group}</h3>
            {rows.map((setting) => (
              <SettingRow setting={setting} />
            ))}
            {group === SHOWCASE_GROUP ? <ShowcaseAdminStatus stats={props.showcase} /> : null}
          </div>
        ))}
      </section>
    </Layout>
  );
}
