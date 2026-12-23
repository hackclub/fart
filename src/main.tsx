import { createRoot } from 'react-dom/client'
import './styles/app.css'
import App from './App'
import { startTheme } from './theme/store'

startTheme()

// The page is still arriving when this runs, so its body may not be there yet.
function mount() {
  const root = document.getElementById('root')
  if (root) createRoot(root).render(<App />)
  else setTimeout(mount, 10)
}

mount()
