/**
 * Profile option lists (FR-PROF-05: education, languages, habits). Adding a list here makes it
 * appear in the admin console's Master data page, in `GET /lookups` and in the app's profile
 * editor; no schema change is needed. The values themselves are data in tbl_lookup_master.
 *
 * Sensitive categories (religion, caste, health, politics, sexuality) are deliberately absent:
 * SRS FR-PROF-05 requires sensitive fields to be optional and justified, and none is justified yet.
 *
 * `selection`: 'single' (one value or none) or 'multi' (up to `max`).
 */
export const LOOKUP_TYPES = {
  language: {
    label: 'Languages',
    selection: 'multi',
    max: 5,
    description: 'Languages members can say they speak. Up to 5 per member.',
  },
  education_level: {
    label: 'Education level',
    selection: 'single',
    description: 'Highest level of education. Shown together with the free-text school or college.',
  },
  drinking: {
    label: 'Drinking',
    selection: 'single',
    description: 'How often a member drinks alcohol.',
  },
  smoking: {
    label: 'Smoking',
    selection: 'single',
    description: 'How often a member smokes.',
  },
  exercise: {
    label: 'Exercise',
    selection: 'single',
    description: 'How often a member works out.',
  },
};

export const LOOKUP_TYPE_KEYS = Object.keys(LOOKUP_TYPES);

/** Most values one member may hold in a list. */
export const maxSelections = (type) => (LOOKUP_TYPES[type].selection === 'multi' ? LOOKUP_TYPES[type].max : 1);

/**
 * Starting values [code, label, icon?], seeded idempotently by `npm run db:seed`; admins edit them
 * afterwards. Icons are keys from icons.json.
 */
export const LOOKUP_SEED = {
  language: [
    ['en', 'English'], ['hi', 'Hindi'], ['bn', 'Bengali'], ['te', 'Telugu'], ['mr', 'Marathi'], ['ta', 'Tamil'],
    ['ur', 'Urdu'], ['gu', 'Gujarati'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['or', 'Odia'], ['pa', 'Punjabi'],
    ['as', 'Assamese'], ['kok', 'Konkani'], ['ne', 'Nepali'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish'],
    ['ar', 'Arabic'], ['ja', 'Japanese'],
  ],
  education_level: [
    ['high_school', 'High school', 'school'], ['diploma', 'Diploma', 'school'], ['vocational', 'Trade or vocational', 'school'],
    ['bachelors', 'Bachelor’s degree', 'school'], ['masters', 'Master’s degree', 'school'], ['doctorate', 'Doctorate', 'science'],
  ],
  drinking: [['never', 'Never', 'no_drinks'], ['rarely', 'Rarely', 'local_cafe'], ['socially', 'Socially', 'wine_bar'], ['often', 'Often', 'local_bar']],
  smoking: [['never', 'Never', 'smoke_free'], ['socially', 'Socially', 'smoking_rooms'], ['regularly', 'Regularly', 'smoking_rooms'], ['quitting', 'Trying to quit', 'smoke_free']],
  exercise: [['never', 'Never', 'bedtime'], ['sometimes', 'Sometimes', 'directions_walk'], ['often', 'Often', 'directions_run'], ['daily', 'Every day', 'fitness_center']],
};
