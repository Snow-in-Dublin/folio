import { folioProject } from '../../vitest.shared.ts'

const project = folioProject('web')

export default { ...project, define: { __WB_E2E__: 'false' } }
