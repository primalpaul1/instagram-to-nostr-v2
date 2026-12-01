<script lang="ts">
  import WizardLayout from '$lib/components/WizardLayout.svelte';
  import HandleStep from '$lib/components/steps/HandleStep.svelte';
  import KeysStep from '$lib/components/steps/KeysStep.svelte';
  import VideosStep from '$lib/components/steps/VideosStep.svelte';
  import ConfirmStep from '$lib/components/steps/ConfirmStep.svelte';
  import ProgressStep from '$lib/components/steps/ProgressStep.svelte';
  import ProgressStepNIP46 from '$lib/components/steps/ProgressStepNIP46.svelte';
  import ProposalCreatedStep from '$lib/components/steps/ProposalCreatedStep.svelte';
  import CompleteStep from '$lib/components/steps/CompleteStep.svelte';
  import ComingSoon from '$lib/components/ComingSoon.svelte';
  import { wizard } from '$lib/stores/wizard';
  import { MIGRATION_PAUSED } from '$lib/migrationStatus';
</script>

<WizardLayout>
  {#if MIGRATION_PAUSED}
    <ComingSoon />
  {:else if $wizard.step === 'handle'}
    <HandleStep />
  {:else if $wizard.step === 'keys'}
    <KeysStep />
  {:else if $wizard.step === 'videos'}
    <VideosStep />
  {:else if $wizard.step === 'confirm'}
    <ConfirmStep />
  {:else if $wizard.step === 'progress'}
    <ProgressStep />
  {:else if $wizard.step === 'progress-nip46'}
    <ProgressStepNIP46 />
  {:else if $wizard.step === 'proposal-created'}
    <ProposalCreatedStep />
  {:else if $wizard.step === 'complete'}
    <CompleteStep />
  {/if}
</WizardLayout>
